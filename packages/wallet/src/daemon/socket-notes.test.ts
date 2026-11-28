import { randomBytes } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AddressAnswerSchema, SignTransactionAnswerSchema } from '@agentpay/solana/contract';
import {
  claimHousePaid,
  type MakefunKeys,
  type MakefunTransaction,
  makefunKeys,
  makefunReader,
  makefunWorld,
} from '@agentpay/solana/fixtures-makefun';
import type {
  AccountOwnerInfo,
  ChainReader,
  SimulatedTokenBalance,
  SimulationResult,
} from '@agentpay/solana/gate';
import { MAINNET_RPC_URL } from '@agentpay/solana/rpc';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { WalletService } from '../api.ts';
import { NOTE_WITHHELD, runSignerd, type Signerd } from '../daemon.ts';
import { policyPath } from '../policy.ts';
import { rotateWallet } from '../rotate.ts';
import {
  type LocalWalletServiceOptions,
  openLocalWalletService,
  openWalletService,
} from '../service.ts';
import { SIGNER_NOTE_MAX_CHARS, SIGNER_NOTES_MAX } from '../socket.ts';
import {
  STAND_IN_ORIGIN,
  STAND_IN_WELL_KNOWN,
  standInPolicy,
  standInRails,
} from '../test-support/makefun-stand-in.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';

/**
 * The notes a wallet writes beside its one answer line reach the caller through the signer
 * daemon's socket: a real daemon on a temp socket, the client the agent's side (`openWalletService`
 * naming the socket, its standard error a list). A retired wallet's `address` and the claim it
 * signs carry their notes to the client, a verb with no note carries none, a stand-in service's
 * hostile notes arrive cleaned and cut, and two requests answered at once keep their notes apart.
 * The daemon's own log still has every note.
 */

const ISSUED = '2026-11-23T04:15:00.000Z';
const NOW = Date.parse(ISSUED) + 30_000;
const TOKEN_PROGRAM = 'TokenkegQfeZyiNwAJbNbGQPZw2pNKyrbW8RCA9vXxfw';
/** The tier every `address` line names through the socket (the line has no `hijack_bound`). */
const TIER = { tier: 'separate-principal' } as const;

/** A Solana address as the reader takes it. */
type Address = Parameters<ChainReader['balance']>[0];

let keys: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  keys = await makefunKeys();
  railsFile = (await standInRails(keys)).file;
});

let root: string;
const daemons: Signerd[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-socket-notes-'));
  mkdirSync(join(root, 'user'));
});

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.close();
  rmSync(root, { recursive: true, force: true });
});

/** JSON with bigints written as numbers, as an RPC answers them. */
function stringifyJson(value: unknown): string {
  const marked = JSON.stringify(value, (_key, v) => (typeof v === 'bigint' ? `\u0000${v}` : v));
  return marked.replace(/"\\u0000(-?\d+)"/g, '$1');
}

function tokenAmount(amount: bigint): Record<string, unknown> {
  return { amount: amount.toString(), decimals: 6, uiAmountString: '0' };
}

/** An account as `getMultipleAccounts` with `jsonParsed` answers it; null when it does not exist. */
function accountJson(info: AccountOwnerInfo | null | undefined): unknown {
  if (info === null || info === undefined) return null;
  const base = {
    owner: info.programOwner,
    lamports: info.lamports,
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
          tokenAmount: tokenAmount(token.amount),
          ...(token.delegate === null
            ? {}
            : { delegate: token.delegate, delegatedAmount: tokenAmount(token.delegatedAmount) }),
          ...(token.closeAuthority === null ? {} : { closeAuthority: token.closeAuthority }),
        },
      },
    },
  };
}

function tokenRows(rows: readonly SimulatedTokenBalance[]): unknown[] {
  return rows.map((row) => ({
    accountIndex: row.accountIndex,
    mint: row.mint,
    ...(row.owner === null ? {} : { owner: row.owner }),
    programId: TOKEN_PROGRAM,
    uiTokenAmount: tokenAmount(row.amount),
  }));
}

/**
 * A reader's simulation as `simulateTransaction` answers it, with the inner instructions it is
 * always asked for: none here (the fixture's programs make no token transfer of the retired
 * wallet's inside their calls).
 */
function simulationJson(result: SimulationResult): unknown {
  if (!result.ok) {
    return { err: JSON.parse(result.error) as unknown, logs: [...result.logs], accounts: null };
  }
  return {
    err: null,
    logs: [...result.logs],
    accounts: result.postAccounts.map(accountJson),
    unitsConsumed: result.unitsConsumed ?? 0n,
    preBalances: [...result.preLamports],
    postBalances: [...result.postLamports],
    preTokenBalances: tokenRows(result.preTokenBalances),
    postTokenBalances: tokenRows(result.postTokenBalances),
    innerInstructions: [],
    returnData: null,
  };
}

/** One JSON-RPC request answered from `reader`. */
async function rpcAnswerOf(
  reader: ChainReader,
  method: string,
  params: unknown[],
): Promise<unknown> {
  const context = { slot: 1 };
  const list = (params[0] ?? []) as Address[];
  switch (method) {
    case 'getMultipleAccounts': {
      const owners = await reader.accountOwners(list);
      return { context, value: list.map((a) => accountJson(owners.get(a))) };
    }
    case 'simulateTransaction': {
      const config = (params[1] ?? {}) as { accounts?: { addresses?: Address[] } };
      const simulated = await reader.simulate(String(params[0]), config.accounts?.addresses ?? []);
      return { context, value: simulationJson(simulated) };
    }
    case 'isBlockhashValid':
      return { context, value: await reader.isBlockhashValid(String(params[0])) };
    case 'getBalance':
      return { context, value: await reader.balance(String(params[0]) as Address) };
    case 'getMinimumBalanceForRentExemption':
      return await reader.rentExemptLamports(Number(params[0]));
    case 'getBlockHeight':
      return 300_000_000;
    case 'getSignatureStatuses':
      return { context, value: list.map(() => null) };
    default:
      throw new Error(`${method} is not served here`);
  }
}

const noStore = async (): Promise<never> => {
  throw new Error('the OS store is never asked in these tests');
};

/**
 * The signer's web: Make.fun's rails from a local Make.fun server the signer's policy lists as
 * standing in for make.fun, and the mainnet RPC over `chain.fx`.
 */
function webOf(chain: { fx: MakefunTransaction | undefined }): typeof fetch {
  return (async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === STAND_IN_WELL_KNOWN) return new Response(railsFile);
    if (!url.startsWith(MAINNET_RPC_URL) || chain.fx === undefined) {
      return new Response('', { status: 404 });
    }
    const call = JSON.parse(String(init?.body)) as { id: unknown; method: string; params?: [] };
    let body: Record<string, unknown>;
    try {
      body = {
        result: await rpcAnswerOf(makefunReader(chain.fx), call.method, call.params ?? []),
      };
    } catch (error) {
      body = { error: { code: -32601, message: (error as Error).message } };
    }
    return new Response(stringifyJson({ jsonrpc: '2.0', id: call.id, ...body }), {
      headers: { 'content-type': 'application/json' },
    });
  }) as typeof fetch;
}

interface Setup {
  signerHome: string;
  socketPath: string;
  userHome: string;
  chain: { fx: MakefunTransaction | undefined };
  /** Every line the daemon's log was written. */
  log: string[];
  /** An agent-side client over the socket, whose standard error is `notes`. */
  client(notes: string[]): WalletService;
}

/** A signer home with a Solana wallet named `solana`; `rotations` rotations of the one in use. */
async function signerHome(rotations: number): Promise<{
  signerHome: string;
  userHome: string;
  env: Record<string, string>;
  chain: { fx: MakefunTransaction | undefined };
  fetch: typeof fetch;
  made: string;
  successors: { wallet: string; address: string }[];
}> {
  const signerHome = join(root, 'signer');
  const userHome = join(root, 'user');
  const chain: { fx: MakefunTransaction | undefined } = { fx: undefined };
  const fetch = webOf(chain);
  const env = { HOME: userHome, AGENTPAY_UNLOCK: 'file' };
  const owner = openLocalWalletService({
    env: { ...env, AGENTPAY_HOME: signerHome },
    envOwner: 'operator',
    fetch,
    now: () => new Date(NOW),
    userHome,
    keyring: noStore,
  });
  const made = await owner.walletNew({ chain: 'solana' });
  if (!made.ok) throw new Error(made.why);
  writeFileSync(policyPath(signerHome), JSON.stringify(standInPolicy()), { mode: 0o600 });
  const successors: { wallet: string; address: string }[] = [];
  for (let i = 0; i < rotations; i++) {
    const rotated = await rotateWallet(
      {
        env: { ...env, AGENTPAY_HOME: signerHome },
        envOwner: 'operator',
        fetch,
        now: () => new Date(NOW),
        userHome,
        keyring: noStore,
      },
      {},
    );
    if (!rotated.ok) throw new Error(rotated.why);
    successors.push(rotated.successor);
  }
  return { signerHome, userHome, env, chain, fetch, made: made.address, successors };
}

/** The daemon over `home` on a temp socket, its log a list. */
async function daemonOver(
  home: Awaited<ReturnType<typeof signerHome>>,
  openService?: (options: LocalWalletServiceOptions) => WalletService,
): Promise<Setup> {
  const socketPath = join(root, 's.sock');
  const log: string[] = [];
  const daemon = await runSignerd({
    home: home.signerHome,
    socketPath,
    env: home.env,
    fetch: home.fetch,
    now: () => new Date(NOW),
    userHome: home.userHome,
    keyring: noStore,
    stderr: (line) => log.push(line),
    ...(openService === undefined ? {} : { openService }),
  });
  daemons.push(daemon);
  return {
    signerHome: home.signerHome,
    socketPath,
    userHome: home.userHome,
    chain: home.chain,
    log,
    client: (notes) =>
      openWalletService({
        env: {
          AGENTPAY_HOME: join(root, 'client'),
          HOME: home.userHome,
          AGENTPAY_SIGNER_SOCKET: socketPath,
        },
        envOwner: 'caller',
        stderr: (line) => notes.push(line),
      }),
  };
}

/** The one line the daemon answers a raw request line with, as sent. */
function rawAnswer(socketPath: string, request: object): Promise<unknown> {
  return new Promise((done, fail) => {
    const conn = connect(socketPath);
    let text = '';
    conn.on('connect', () => conn.write(`${JSON.stringify(request)}\n`));
    conn.on('data', (chunk) => {
      text += chunk.toString('utf8');
      const newline = text.indexOf('\n');
      if (newline === -1) return;
      conn.destroy();
      done(JSON.parse(text.slice(0, newline)) as unknown);
    });
    conn.on('error', fail);
  });
}

describe("a retired wallet's notes through the signer socket", () => {
  it('`address --wallet <retired>` shows the retired note at the client, and in the log', async () => {
    const home = await signerHome(1);
    const s = await daemonOver(home);
    const [successor] = home.successors;
    if (successor === undefined) throw new Error('no successor');
    const notes: string[] = [];
    const answer = await s.client(notes).address({ wallet: 'solana' });
    expect(answer, JSON.stringify(answer)).toMatchObject({
      ok: true,
      address: home.made,
      wallet: 'solana',
      ...TIER,
    });
    // The contract's strict address line, nothing of the envelope in it.
    AddressAnswerSchema.parse(answer);
    expect(notes).toHaveLength(1);
    const [note] = notes;
    expect(note).toContain('wallet solana was retired at');
    expect(note).toContain('it answers its address');
    expect(note).toContain(`in favour of ${successor.wallet} (${successor.address})`);
    // The daemon's log has it as before.
    expect(s.log).toEqual(notes);

    // On the wire: the envelope around the answer line.
    const raw = (await rawAnswer(s.socketPath, {
      method: 'address',
      params: { wallet: 'solana' },
    })) as { answer: unknown; notes: unknown };
    expect(Object.keys(raw).sort()).toEqual(['answer', 'notes']);
    expect(raw.answer).toEqual(answer);
    expect(raw.notes).toEqual(notes);
  }, 60_000);

  it('a claim signed by a retired wallet shows where its proceeds wait and the sweep', async () => {
    const home = await signerHome(1);
    const s = await daemonOver(home);
    const [successor] = home.successors;
    if (successor === undefined) throw new Error('no successor');
    const world = await makefunWorld({
      ...keys,
      wallet: { address: home.made } as unknown as MakefunKeys['wallet'],
    });
    const claim = await claimHousePaid(world);
    s.chain.fx = claim;
    const notes: string[] = [];
    const signed = await s.client(notes).signTransaction({
      transaction: claim.wire,
      chain: 'solana',
      origin: STAND_IN_ORIGIN,
      wallet: 'solana',
    });
    expect(signed.ok, JSON.stringify(signed)).toBe(true);
    const line = SignTransactionAnswerSchema.parse(signed);
    expect(line.signer).toBe(home.made);
    expect(signed).not.toHaveProperty('notes');
    expect(notes).toHaveLength(1);
    const [note] = notes;
    expect(note).toContain('wallet solana was retired at');
    expect(note).toContain('it holds no token transfer of its own and loses no token, net');
    expect(note).toContain(`${successor.wallet} (${successor.address})`);
    expect(note).toContain('agentpay wallet rotate --wallet solana --sweep');
    expect(s.log).toEqual(notes);
  }, 60_000);

  it('a verb with no note shows none, and its answer travels bare', async () => {
    const home = await signerHome(1);
    const s = await daemonOver(home);
    const notes: string[] = [];
    const client = s.client(notes);
    const address = await client.address({});
    expect(address).toMatchObject({ ok: true, wallet: 'solana-2', ...TIER });
    expect((await client.walletList()).ok).toBe(true);
    expect((await client.policyShow()).ok).toBe(true);
    expect(notes).toEqual([]);
    expect(s.log).toEqual([]);
    const raw = (await rawAnswer(s.socketPath, { method: 'address', params: {} })) as object;
    expect(raw).toMatchObject({ ok: true, wallet: 'solana-2' });
    expect(raw).not.toHaveProperty('notes');
  }, 60_000);

  it('two retired addresses asked at once each show their own note', async () => {
    const home = await signerHome(2);
    const s = await daemonOver(home);
    const [first, second] = [[] as string[], [] as string[]];
    const answers = await Promise.all([
      s.client(first).address({ wallet: 'solana' }),
      s.client(second).address({ wallet: 'solana-2' }),
    ]);
    expect(answers.map((a) => a.ok && a.wallet)).toEqual(['solana', 'solana-2']);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0]).toMatch(/^wallet solana was retired at /);
    expect(second[0]).toMatch(/^wallet solana-2 was retired at /);
    expect([...s.log].sort()).toEqual([...first, ...second].sort());
  }, 60_000);
});

/** A deferred: a promise and the call that settles it. */
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve = () => {};
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

/** A control character, or one that reorders or hides text on a screen. */
function hidden(char: string): boolean {
  const code = char.codePointAt(0) ?? 0;
  return (
    code < 0x20 ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x2028 && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/** An `address` answer as the stand-in gives it. */
function addressLine(wallet: string) {
  return {
    ok: true as const,
    address: 'So11111111111111111111111111111111111111112',
    wallet,
    chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
    tier: 'encrypted-file',
  };
}

describe("a stand-in service's notes through the signer socket", () => {
  it('arrive cleaned of control and reordering characters, cut, and at most so many', async () => {
    const home = await signerHome(0);
    const hostile =
      '\u001b[2J\u001b]0;owned\u0007red\u0000 \u202eevil\u202c \u2066iso\u2069 \u200bzw\u200f\r\nnext\u2028line\u0085c1\ufeff';
    const long = `${'x'.repeat(SIGNER_NOTE_MAX_CHARS + 500)}`;
    const extra = 3;
    const s = await daemonOver(home, (options) => {
      const write = options.stderr ?? (() => {});
      return {
        address: async (input) => {
          write(hostile);
          write(long);
          write('\u0000\u001b\u202e');
          for (let i = 0; i < SIGNER_NOTES_MAX - 3 + extra; i++) write(`note ${i}`);
          return addressLine(input.wallet ?? 'solana');
        },
      } as Partial<WalletService> as WalletService;
    });
    const notes: string[] = [];
    const answer = await s.client(notes).address({});
    expect(answer).toMatchObject({ ok: true, wallet: 'solana', ...TIER });
    // The daemon's log has every note as written.
    expect(s.log).toHaveLength(SIGNER_NOTES_MAX + extra);
    expect(s.log[0]).toBe(hostile);

    expect(notes[0]).toBe('[2J]0;ownedred evil iso zwnextlinec1');
    expect(notes[1]).toHaveLength(SIGNER_NOTE_MAX_CHARS);
    expect(notes[1]).toBe(`${'x'.repeat(SIGNER_NOTE_MAX_CHARS - 1)}…`);
    // The third, nothing but what is stripped, is dropped; the rest up to the limit are shown.
    expect(notes.slice(2, -1)).toEqual(
      Array.from({ length: SIGNER_NOTES_MAX - 3 }, (_, i) => `note ${i}`),
    );
    expect(notes.at(-1)).toBe(
      `the signer daemon sent ${extra} more notes with this answer than the ${SIGNER_NOTES_MAX} shown`,
    );
    for (const note of notes) expect([...note].filter(hidden), note).toEqual([]);
  }, 60_000);

  it("withholds a note in which the vault's fingerprints find a held key", async () => {
    const signerHomeDir = join(root, 'signer');
    const userHome = join(root, 'user');
    const unlock = unlockSources({
      home: signerHomeDir,
      env: { AGENTPAY_UNLOCK: 'file' },
      keyring: noStore,
    });
    const vault = await Vault.load({ home: signerHomeDir, unlock, userHome });
    const seed = new Uint8Array(randomBytes(32));
    // A fresh key, fingerprinted in its hex-seed form (the one the stand-in's note writes).
    const keyText = Buffer.from(seed).toString('hex');
    await vault.seal({ name: 'solana', family: 'solana', key: seed, encodings: [keyText] });
    seed.fill(0);
    const home = {
      signerHome: signerHomeDir,
      userHome,
      env: { HOME: userHome, AGENTPAY_UNLOCK: 'file' },
      chain: { fx: undefined },
      fetch: webOf({ fx: undefined }),
      made: '',
      successors: [],
    };
    const s = await daemonOver(home, (options) => {
      const write = options.stderr ?? (() => {});
      return {
        address: async () => {
          write(`a note that names the key ${keyText} by mistake`);
          write('a note with no key');
          return addressLine('solana');
        },
      } as Partial<WalletService> as WalletService;
    });
    const notes: string[] = [];
    expect((await s.client(notes).address({})).ok).toBe(true);
    expect(notes).toEqual([NOTE_WITHHELD, 'a note with no key']);
    expect(notes.join('\n')).not.toContain(keyText);
  }, 60_000);

  it('two requests answered at once, one across the signing turn, keep their notes apart', async () => {
    const home = await signerHome(0);
    const aHolds = deferred();
    const bothBefore = deferred();
    let before = 0;
    const s = await daemonOver(home, (options) => {
      const write = options.stderr ?? (() => {});
      const serialize = options.serialize ?? ((task) => task());
      return {
        address: async (input) => {
          const wallet = input.wallet ?? 'none';
          write(`${wallet} before its turn`);
          if (++before === 2) bothBefore.resolve();
          // `a` takes the signing turn and holds it; `b` waits behind it in the turn.
          await serialize(async () => {
            if (wallet === 'a') await aHolds.promise;
            await new Promise((done) => setTimeout(done, 5));
            write(`${wallet} in its turn`);
          });
          write(`${wallet} after its turn`);
          return addressLine(wallet);
        },
      } as Partial<WalletService> as WalletService;
    });
    const [a, b] = [[] as string[], [] as string[]];
    const asked = [s.client(a).address({ wallet: 'a' })];
    await new Promise((done) => setTimeout(done, 20));
    asked.push(s.client(b).address({ wallet: 'b' }));
    await bothBefore.promise;
    aHolds.resolve();
    const answers = await Promise.all(asked);
    expect(answers.map((x) => x.ok && x.wallet)).toEqual(['a', 'b']);
    expect(a).toEqual(['a before its turn', 'a in its turn', 'a after its turn']);
    expect(b).toEqual(['b before its turn', 'b in its turn', 'b after its turn']);
    // The log interleaves them as they were written.
    expect(s.log.slice(0, 2)).toEqual(['a before its turn', 'b before its turn']);
  }, 60_000);
});
