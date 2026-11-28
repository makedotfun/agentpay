import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  type AddressAnswer,
  type FailureAnswer,
  FailureAnswerSchema,
  failure,
  SOLANA_MAINNET,
  USDC_MINT_MAINNET,
} from '@agentpay/solana/contract';
import { decodeWire } from '@agentpay/solana/decode';
import { freshAddress, freshBlockhash, tokenAccountOf } from '@agentpay/solana/fixtures';
import { MAINNET_RPC_URL } from '@agentpay/solana/rpc';
import type { AllowanceLine, StatusAnswer, WalletService } from '@agentpay/wallet/api';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type OpenService, run, usage } from '../cli.ts';
import type { CliStdin } from '../frame.ts';

/**
 * `agentpay allowance request` and `agentpay allowance show` through `run()` over a fake wallet
 * service: request prints the owner's approve unsigned, with the address to approve, and reads
 * only a blockhash, from the RPC the caller may use (one the policy lists; the public endpoint
 * over a signer's socket); no verb signs anything; show answers the allowance as
 * `status` reads it. Nothing reaches a network or a key.
 */

const WALLET = freshAddress();

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-allowance-'));
  mkdirSync(join(root, 'agentpay'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const noStdin: CliStdin = {
  isTTY: false,
  async *[Symbol.asyncIterator]() {},
};

interface Ran {
  exit: number;
  text: string;
  stderr: string;
  line: Record<string, unknown>;
}

/** An RPC that answers `getLatestBlockhash`, recording every URL it is asked at. */
function rpc() {
  const blockhash = freshBlockhash();
  const urls: string[] = [];
  const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    urls.push(input instanceof Request ? input.url : String(input));
    const body = JSON.parse(String(init?.body)) as { id: unknown; method: string };
    if (body.method !== 'getLatestBlockhash') {
      return Response.json({ jsonrpc: '2.0', id: body.id, error: { code: -32601, message: 'no' } });
    }
    return Response.json({
      jsonrpc: '2.0',
      id: body.id,
      result: { context: { slot: 9 }, value: { blockhash, lastValidBlockHeight: 777 } },
    });
  });
  return { blockhash, urls, fetch: fetch as unknown as typeof globalThis.fetch };
}

/** A service with `address` and `status` given; every signing method is a spy that must stay idle. */
function fake(methods: Partial<WalletService>) {
  const signs = {
    signTransaction: vi.fn(async () => failure('internal', 'never asked')),
    signMessage: vi.fn(async () => failure('internal', 'never asked')),
    pay: vi.fn(async () => failure('internal', 'never asked')),
    send: vi.fn(async () => failure('internal', 'never asked')),
  };
  const service = new Proxy(
    { ...signs, ...methods },
    {
      get: (target, key) =>
        key === 'then'
          ? undefined
          : ((target as Record<string | symbol, unknown>)[key] ??
            (async () => failure('internal', `${String(key)} is not faked here`))),
    },
  ) as WalletService;
  const open = vi.fn<OpenService>(() => service);
  return { open, signs };
}

const address = async (): Promise<AddressAnswer> => ({
  ok: true,
  address: WALLET,
  wallet: 'solana',
  chain: SOLANA_MAINNET,
  tier: 'encrypted-file',
});

async function cli(
  argv: readonly string[],
  open: OpenService,
  options: { env?: Record<string, string>; fetch?: typeof globalThis.fetch } = {},
): Promise<Ran> {
  const writes: string[] = [];
  let stderr = '';
  const exit = await run(
    argv,
    {
      stdin: noStdin,
      stdout: (text) => {
        writes.push(text);
      },
      stderr: (text) => {
        stderr += text;
      },
      env: {
        AGENTPAY_HOME: join(root, 'agentpay'),
        HOME: root,
        AGENTPAY_UNLOCK: 'file',
        ...options.env,
      },
      cwd: root,
      ...(options.fetch === undefined ? {} : { service: { fetch: options.fetch } }),
    },
    open,
  );
  expect(writes, 'exactly one stdout line').toHaveLength(1);
  const text = writes[0] ?? '';
  expect(text.indexOf('\n')).toBe(text.length - 1);
  return { exit, text, stderr, line: JSON.parse(text) as Record<string, unknown> };
}

function refused(ran: Ran, exit: number, rule: string): FailureAnswer {
  const parsed = FailureAnswerSchema.parse(ran.line);
  expect(parsed.rule, parsed.why).toBe(rule);
  expect(parsed.exit).toBe(exit);
  expect(ran.exit).toBe(exit);
  return parsed;
}

describe('agentpay allowance request', () => {
  it("prints the owner's approve unsigned and the address to approve, and signs nothing", async () => {
    const owner = freshAddress();
    const chain = rpc();
    const { open, signs } = fake({ address });

    const ran = await cli(['allowance', 'request', '--owner', owner, '--amount', '2'], open, {
      fetch: chain.fetch,
    });

    expect(ran.exit, ran.text).toBe(0);
    const tokenAccount = await tokenAccountOf(owner, USDC_MINT_MAINNET as typeof owner);
    expect(ran.line).toMatchObject({
      ok: true,
      chain: SOLANA_MAINNET,
      wallet: 'solana',
      delegate: WALLET,
      owner,
      mint: USDC_MINT_MAINNET,
      token_account: tokenAccount,
      amount: '2000000',
      decimals: 6,
      encoding: 'base64',
      blockhash: chain.blockhash,
      last_valid_block_height: '777',
      policy_field: 'allowance',
      allowance: { owner, mint: USDC_MINT_MAINNET, token_account: tokenAccount },
    });
    const decoded = decodeWire(ran.line.transaction as string, 'base64');
    expect(decoded.feePayer).toBe(owner);
    expect(decoded.signers).toEqual([{ address: owner, signature: null }]);
    expect(decoded.instructions[0]?.accounts).toContain(WALLET);
    // Read from the chain's public endpoint (no override set), once, for the blockhash only.
    expect(chain.urls).toEqual([MAINNET_RPC_URL]);
    for (const spy of Object.values(signs)) expect(spy).not.toHaveBeenCalled();
  });

  it("over a signer's socket reads the blockhash from the public endpoint, never the caller's RPC", async () => {
    const chain = rpc();
    const { open } = fake({ address });

    const ran = await cli(
      ['allowance', 'request', '--owner', freshAddress(), '--amount', '1'],
      open,
      {
        fetch: chain.fetch,
        env: {
          AGENTPAY_SIGNER_SOCKET: join(root, 'signer.sock'),
          AGENTPAY_SOLANA_RPC_URL: 'http://127.0.0.1:43160',
        },
      },
    );

    expect(ran.exit, ran.text).toBe(0);
    expect(chain.urls).toEqual([MAINNET_RPC_URL]);
  });

  it('as the caller, uses an RPC override only when the policy lists it', async () => {
    const chain = rpc();
    const { open } = fake({ address });
    const listed = 'http://127.0.0.1:43161';
    const argv = ['allowance', 'request', '--owner', freshAddress(), '--amount', '1'];

    const unlisted = refused(
      await cli(argv, open, { fetch: chain.fetch, env: { AGENTPAY_SOLANA_RPC_URL: listed } }),
      2,
      'usage',
    );
    expect(unlisted.why).toContain("the policy's rpc field");
    expect(chain.urls).toEqual([]);

    writeFileSync(
      join(root, 'agentpay', 'policy.json'),
      JSON.stringify({ v: 1, rpc: { [SOLANA_MAINNET]: [listed] } }),
    );
    const ran = await cli(argv, open, {
      fetch: chain.fetch,
      env: { AGENTPAY_SOLANA_RPC_URL: listed },
    });
    expect(ran.exit, ran.text).toBe(0);
    expect(chain.urls).toEqual([listed]);
  });

  it('refuses a bad owner or amount before anything is read, naming the flag', async () => {
    const chain = rpc();
    const { open } = fake({ address });

    const owner = refused(
      await cli(['allowance', 'request', '--owner', 'nobody', '--amount', '1'], open, {
        fetch: chain.fetch,
      }),
      2,
      'usage',
    );
    expect(owner.why).toContain('the owner given is not a Solana address');
    const amount = refused(
      await cli(['allowance', 'request', '--owner', freshAddress(), '--amount', '-1'], open, {
        fetch: chain.fetch,
      }),
      2,
      'usage',
    );
    expect(amount.why).toContain('--amount');
    refused(await cli(['allowance', 'request', '--amount', '1'], open), 2, 'usage');
    expect(chain.urls).toEqual([]);
  });

  it('answers the wallet lookup as the service does', async () => {
    const { open } = fake({
      address: async () => failure('no_wallet', 'no Solana wallet is in use'),
    });
    refused(
      await cli(['allowance', 'request', '--owner', freshAddress(), '--amount', '1'], open),
      3,
      'no_wallet',
    );
  });
});

describe('agentpay allowance show', () => {
  const line: AllowanceLine = {
    owner: freshAddress(),
    mint: USDC_MINT_MAINNET,
    token_account: freshAddress(),
    chain: SOLANA_MAINNET,
    delegate: WALLET,
    usable: true,
    delegated_amount: '1500000',
    balance: '9000000',
    spendable: '1500000',
    why: null,
  };
  const status = (allowance: AllowanceLine | null | undefined) => async () =>
    ({
      ok: true,
      policy_path: '/signer/policy.json',
      ...(allowance === undefined ? {} : { allowance }),
    }) as StatusAnswer;

  it('answers the allowance as status reads it, and null with none', async () => {
    const shown = await cli(['allowance', 'show'], fake({ status: status(line) }).open);
    expect(shown.exit).toBe(0);
    expect(shown.line).toEqual({ ok: true, policy_path: '/signer/policy.json', allowance: line });

    for (const none of [null, undefined]) {
      const empty = await cli(['allowance', 'show'], fake({ status: status(none) }).open);
      expect(empty.line).toEqual({ ok: true, policy_path: '/signer/policy.json', allowance: null });
    }
  });

  it("answers status's refusal as it is", async () => {
    const { open } = fake({
      status: async () => failure('internal', 'the policy file is invalid'),
    });
    refused(await cli(['allowance', 'show'], open), 1, 'internal');
  });
});

describe('the help', () => {
  it('says no verb signs an approve, and what an allowance cannot pay', () => {
    const text = usage();
    expect(text).toContain('agentpay allowance request --owner <value> --amount <value>');
    expect(text).toContain('agentpay allowance show');
    expect(text).toContain('nothing here signs an approve');
    expect(text).toContain("refused beside a pinned program's");
    expect(text).toContain("never be the allowance's owner");
  });
});

describe('policy set allowance', () => {
  /** stdin that is a terminal, answering `typed` to the one question asked. */
  const terminal = (typed: string): CliStdin => ({
    isTTY: true,
    async *[Symbol.asyncIterator]() {
      yield `${typed}\n`;
    },
  });

  async function set(value: string, stdin: CliStdin, env: Record<string, string> = {}) {
    const writes: string[] = [];
    let stderr = '';
    const exit = await run(['policy', 'set', 'allowance', value], {
      stdin,
      stdout: (text) => {
        writes.push(text);
      },
      stderr: (text) => {
        stderr += text;
      },
      env: { AGENTPAY_HOME: join(root, 'agentpay'), HOME: root, AGENTPAY_UNLOCK: 'file', ...env },
      cwd: root,
    });
    return { exit, stderr, line: JSON.parse(writes[0] ?? '') as Record<string, unknown> };
  }

  it("records the allowance only at the vault user's terminal, the field's name typed back", async () => {
    const owner = freshAddress();
    const entry = {
      owner,
      mint: USDC_MINT_MAINNET,
      token_account: await tokenAccountOf(owner, USDC_MINT_MAINNET as typeof owner),
    };
    const value = JSON.stringify(entry);

    const agent = await set(value, noStdin);
    expect(agent.exit).toBe(2);
    expect(agent.line).toMatchObject({ ok: false, rule: 'usage' });
    expect(String(agent.line.why)).toContain('needs an interactive terminal');

    const over = await set(value, terminal('allowance'), {
      AGENTPAY_SIGNER_SOCKET: join(root, 'signer.sock'),
    });
    expect(over.exit).toBe(2);
    expect(String(over.line.why)).toContain("is not served on the signer's socket");

    const recorded = await set(value, terminal('allowance'));
    expect(recorded.exit, JSON.stringify(recorded.line)).toBe(0);
    expect(recorded.line).toMatchObject({ ok: true, key: 'allowance', new: entry, widened: true });
  });
});
