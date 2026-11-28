import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { formatLine, parseLine, type Verb } from '@agentpay/solana/contract';
import {
  entryFeeHousePaid,
  type MakefunChainState,
  type MakefunKeys,
  makefunKeys,
  makefunWorld,
  textBytes,
} from '@agentpay/solana/fixtures-makefun';
import type { AccountOwnerInfo } from '@agentpay/solana/gate';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome } from '../api.ts';
import { runSignerd, type Signerd } from '../daemon.ts';
import { policyPath } from '../policy.ts';
import { openLocalWalletService, openWalletService } from '../service.ts';
import {
  STAND_IN_ORIGIN,
  STAND_IN_WELL_KNOWN,
  standInPolicy,
  standInRails,
  standInTexts,
} from '../test-support/makefun-stand-in.ts';

/**
 * Every contract verb answered through the signer daemon's socket is the contract's own line:
 * a real daemon on a temp socket, the agent's side a client whose home is empty, and each answer
 * written as the CLI prints it (`formatLine`) and read back by the contract's `parseLine`, which
 * holds each line to its strict schema. The separate principal's tier changes the `tier` an
 * answer names and the `hijack_bound` of a line that carries one, and adds no member.
 */

const ISSUED = '2026-11-23T04:15:00.000Z';
const NOW = Date.parse(ISSUED) + 30_000;
const RPC_URL = 'http://127.0.0.1:43041';

let keys: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  keys = await makefunKeys();
  railsFile = (await standInRails(keys)).file;
});

let root: string;
const daemons: Signerd[] = [];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-socket-contract-'));
  mkdirSync(join(root, 'user'));
});

afterEach(async () => {
  for (const daemon of daemons.splice(0)) await daemon.close();
  rmSync(root, { recursive: true, force: true });
});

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

/**
 * The web the signer sees: Make.fun's rails from a local Make.fun server the signer's policy lists
 * as standing in for make.fun, the RPC stub over `chain`.
 */
function webOf(chain: { state: MakefunChainState | undefined }): typeof fetch {
  return (async (input: Request | string | URL, init?: RequestInit) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === STAND_IN_WELL_KNOWN) return new Response(railsFile);
    if (!url.startsWith(RPC_URL)) return new Response('', { status: 404 });
    const call = JSON.parse(String(init?.body)) as {
      id: unknown;
      method: string;
      params: unknown[];
    };
    const context = { slot: 1 };
    const list = (call.params?.[0] ?? []) as string[];
    const accounts = (chain.state?.accounts ?? new Map()) as ReadonlyMap<string, AccountOwnerInfo>;
    let answer: Record<string, unknown>;
    switch (call.method) {
      case 'isBlockhashValid':
        answer = {
          result: { context, value: (chain.state?.blockhashes ?? []).includes(String(list)) },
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
        answer = { error: { code: -32601, message: `${call.method} is not served here` } };
    }
    return Response.json({ jsonrpc: '2.0', id: call.id, ...answer });
  }) as typeof fetch;
}

const noStore = async (): Promise<never> => {
  throw new Error('the OS store is never asked in these tests');
};

/** The answer as the CLI prints it, read back by the contract's `parseLine` for `verb`. */
function contractLine(verb: Verb, answer: Outcome<object>) {
  return parseLine(verb, formatLine(answer as Parameters<typeof formatLine>[0]));
}

describe("the signer socket's answers are the contract's lines", () => {
  it('address, sign-message, sign-transaction, scan and a refused wallet new each parse', async () => {
    const signerHome = join(root, 'signer');
    const userHome = join(root, 'user');
    const socketPath = join(root, 's.sock');
    const chain: { state: MakefunChainState | undefined } = { state: undefined };
    const fetch = webOf(chain);
    const env = { HOME: userHome, AGENTPAY_UNLOCK: 'file', AGENTPAY_SOLANA_RPC_URL: RPC_URL };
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
    daemons.push(
      await runSignerd({
        home: signerHome,
        socketPath,
        env,
        fetch,
        now: () => new Date(NOW),
        userHome,
        keyring: noStore,
        stderr: () => {},
      }),
    );
    const client = openWalletService({
      env: {
        AGENTPAY_HOME: join(root, 'client'),
        HOME: userHome,
        AGENTPAY_SIGNER_SOCKET: socketPath,
      },
      envOwner: 'caller',
      cwd: root,
    });

    // `address` (and `wallet new`'s line, the same schema): `tier` alone, no `hijack_bound`.
    const address = contractLine('address', await client.address({}));
    expect(address).toEqual({
      ok: true,
      address: made.address,
      wallet: made.wallet,
      chain: made.chain,
      tier: 'separate-principal',
    });

    const texts = standInTexts({
      wallet: made.address,
      other: keys.other.address,
      payout: keys.payout.address,
      issuedAt: ISSUED,
    });
    const text = { bytes: textBytes(texts.entryV1), chain: 'solana', origin: STAND_IN_ORIGIN };
    const signedText = contractLine('sign-message', await client.signMessage(text));
    expect(signedText).toMatchObject({
      ok: true,
      tier: 'separate-principal',
      hijack_bound: 'policy',
    });

    const world = await makefunWorld({
      ...keys,
      wallet: { address: made.address } as unknown as MakefunKeys['wallet'],
    });
    const fee = entryFeeHousePaid(world);
    chain.state = fee.chain;
    const signed = contractLine(
      'sign-transaction',
      await client.signTransaction({
        transaction: fee.wire,
        chain: 'solana',
        origin: STAND_IN_ORIGIN,
      }),
    );
    expect(signed).toMatchObject({
      ok: true,
      signer: made.address,
      tier: 'separate-principal',
      hijack_bound: 'policy',
    });

    writeFileSync(join(root, 'notes.txt'), 'nothing held here\n');
    const scanned = contractLine('scan', await client.scan({ paths: ['notes.txt'] }));
    expect(scanned).toEqual({ ok: true, clean: true, hits: [] });

    // The owner's act is refused over the socket, as the contract's failure line.
    const refused = contractLine('wallet new', await client.walletNew({ chain: 'solana' }));
    expect(refused).toMatchObject({ ok: false, exit: 2, rule: 'usage' });
  }, 60_000);
});
