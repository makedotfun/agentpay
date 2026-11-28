import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  FailureAnswerSchema,
  type SignTransactionAnswer,
  SignTransactionAnswerSchema,
} from '@agentpay/solana/contract';
import {
  claimForward,
  claimHousePaid,
  MAKEFUN_ORIGIN,
  type MakefunKeys,
  type MakefunTransaction,
  makefunKeys,
  makefunReader,
  makefunWorld,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import type { ChainReader } from '@agentpay/solana/gate';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Outcome } from '../api.ts';
import { signTransaction } from '../ops/sign-transaction.ts';
import { loadPolicy } from '../policy.ts';
import { RailsStore } from '../rails-store.ts';
import { type RotateAnswer, type RotateContext, rotate } from '../rotate.ts';
import { shippedWith } from '../test-support/makefun-stand-in.ts';
import { unlockSources } from '../unlock.ts';
import { Vault } from '../vault.ts';
import { SpendWindow } from '../window.ts';

/**
 * What a wallet rotated out by `rotate` still collects: a claim it forwards on to
 * the wallet that replaced it signs, whether that is its recorded successor or, after the
 * successor was itself rotated out, the wallet in its place now; the same claim forwarded to an
 * account the rails pin is refused. A home on the file unlock tier, Make.fun's signed test rails
 * pinned, Make.fun's fixtures built for the first wallet's address. Nothing reaches a network.
 */

let makefun: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  makefun = await makefunKeys();
  railsFile = (await testRails(makefun)).file;
});

/**
 * `reader` whose simulation answers the inner instructions it is asked for, as a node does: the
 * fixtures' wires make no token transfer of the retired wallet's inside a program's call. A
 * retired wallet refuses a simulation that leaves them out (it could not judge them).
 */
function answeringInner(reader: ChainReader): ChainReader {
  return new Proxy(reader, {
    get(target, property) {
      if (property === 'simulate') {
        return async (...args: Parameters<ChainReader['simulate']>) => {
          const answer = await target.simulate(...args);
          return answer.ok ? { ...answer, innerTransfers: [] } : answer;
        };
      }
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-rotate-collect-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

async function home() {
  const home = join(root, 'home');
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
  const first = await vault.seal({
    name: 'solana',
    family: 'solana',
    key: crypto.getRandomValues(new Uint8Array(32)),
  });
  vault.use('solana');
  writeFileSync(join(home, 'policy.json'), JSON.stringify({ v: 1 }), { mode: 0o600 });
  const rails = new RailsStore({
    home,
    fetch: async (url) =>
      new URL(String(url)).origin === MAKEFUN_ORIGIN
        ? new Response(railsFile)
        : new Response('not here', { status: 404 }),
    // Make.fun's key as this test's rails signer: the pin holds whatever key agentpay ships.
    builtins: shippedWith(makefun.railsSigner.address),
  });
  await rails.addRails(MAKEFUN_ORIGIN);
  const spendFile = join(home, 'wallets', 'mcp-spend.json');
  const window = (caps: ConstructorParameters<typeof SpendWindow>[0]) =>
    new SpendWindow({ ...caps, file: spendFile });
  const policy = () => loadPolicy(home, {});
  const ctx: RotateContext = {
    vault,
    policy,
    reader: () => {
      throw new Error('a rotation without --sweep reads no chain');
    },
    window,
    submitter: () => {
      throw new Error('a rotation without --sweep sends nothing');
    },
    fetch: async () => {
      throw new Error('no relay in this test');
    },
  };
  const world = await makefunWorld({
    ...makefun,
    wallet: { address: first.address } as unknown as MakefunKeys['wallet'],
  });
  const notes: string[] = [];
  const sign = (fx: MakefunTransaction): Promise<Outcome<SignTransactionAnswer>> =>
    signTransaction(
      {
        vault,
        rails,
        policy,
        reader: () => answeringInner(makefunReader(fx)),
        window,
        note: (line) => {
          notes.push(line);
        },
      },
      { transaction: fx.wire, chain: 'solana', wallet: 'solana', origin: MAKEFUN_ORIGIN },
    );
  const rotated = async (wallet?: string): Promise<RotateAnswer> => {
    const answer = await rotate(ctx, wallet === undefined ? {} : { wallet });
    if (!answer.ok) throw new Error(`expected a rotation: ${answer.why}`);
    return answer;
  };
  return { first, world, notes, sign, rotated };
}

describe('a wallet rotated out collects, and forwards only to the wallet that replaced it', () => {
  it('forwards a claim to its successor, then to the wallet in its place after a second rotation', async () => {
    const h = await home();
    const second = (await h.rotated()).successor;

    const toSecond = SignTransactionAnswerSchema.parse(
      await h.sign(await claimForward(h.world, second.address as never, { shape: 'house' })),
    );
    expect(toSecond.signer).toBe(h.first.address);
    expect(h.notes.at(-1)).toContain(
      `it sent 25 USDC on to its successor solana-2 (${second.address})`,
    );

    // solana-2 rotated out in turn: the first wallet's legs may go to either wallet of the owner's
    // that replaced it, and to no one else.
    const third = (await h.rotated('solana-2')).successor;
    expect(third.wallet).toBe('solana-3');
    SignTransactionAnswerSchema.parse(
      await h.sign(await claimForward(h.world, third.address as never, { shape: 'house' })),
    );
    expect(h.notes.at(-1)).toContain(
      `it sent 25 USDC on to its successor solana-3 (${third.address})`,
    );
    SignTransactionAnswerSchema.parse(
      await h.sign(await claimForward(h.world, second.address as never, { shape: 'house' })),
    );

    // A plain claim still signs, and what it brings waits for the sweep to the recorded successor.
    SignTransactionAnswerSchema.parse(await h.sign(await claimHousePaid(h.world)));
    expect(h.notes.at(-1)).toContain('25 USDC came in to it');
    expect(h.notes.at(-1)).toContain(`its successor solana-2 (${second.address})`);

    // To the fund the rails pin: refused, naming the wallet in its place now.
    const refused = FailureAnswerSchema.parse(
      await h.sign(await claimForward(h.world, makefun.fund.address, { shape: 'house' })),
    );
    expect(refused).toMatchObject({ exit: 3, rule: 'wallet_retired', successor: third.address });
    expect(refused.why).toContain(`25 USDC to ${makefun.fund.address}`);
  });
});
