import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from '@agentpay/sdk';
import {
  type FailureAnswer,
  FailureAnswerSchema,
  failure,
  SOLANA_MAINNET,
  USDC_MINT_MAINNET,
} from '@agentpay/solana/contract';
import {
  entryFeeHousePaid,
  type MakefunChainState,
  type MakefunKeys,
  makefunKeys,
  makefunWorld,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import type { AccountOwnerInfo } from '@agentpay/solana/gate';
import { RAILS_WELL_KNOWN_PATH } from '@agentpay/solana/rails';
import { MAINNET_RPC_URL } from '@agentpay/solana/rpc';
import {
  type PayAnswer,
  type PayFailureAnswer,
  PayFailureAnswerSchema,
  type PayInput,
  type SendAnswer,
  type SendInput,
  type WalletService,
} from '@agentpay/wallet/api';
import { type BaseHalf, MAX_BODY_BYTES, pay } from '@agentpay/wallet/pay';
import { loadPolicy, policyPath } from '@agentpay/wallet/policy';
import { openWalletService } from '@agentpay/wallet/service';
import { SpendWindow } from '@agentpay/wallet/window';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { type OpenService, run, usage } from '../cli.ts';
import type { CliStdin } from '../frame.ts';

/**
 * `agentpay pay` and `agentpay send` through `run()` over a fake wallet service:
 * the flags reach the service as its inputs, each line is the service's answer as it is (one JSON
 * line that parses), a refusal is the contract's failure line with its exit (an origin held for
 * the owner is exit 5, a failed payment's rules keep theirs), and a body over the cap is cut and says
 * so, by the wallet's own `pay` behind the fake. Nothing reaches a network or a key.
 */

const URL_ = 'https://pay.example.test/v1/report?id=7';
const WALLET = '9WzDXwBbmkg8ZTbNMqUxvQRAyrZzDsGYdLVL9zYtAWWM';
const PAYEE = 'BPFLoaderUpgradeab1e11111111111111111111111';
const SIGNATURE =
  '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-pay-'));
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

/** Runs argv over `open`, checking the one stdout line. */
async function cli(argv: readonly string[], open: OpenService): Promise<Ran> {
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
      env: { AGENTPAY_HOME: join(root, 'agentpay'), HOME: root, AGENTPAY_UNLOCK: 'file' },
      cwd: root,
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

/** A service whose `pay` and `send` are given; any other method is not this test's. */
function fake(methods: Partial<WalletService>) {
  const service = new Proxy(methods, {
    get: (target, key) =>
      // Not a thenable: nothing awaiting the service mistakes it for a promise.
      key === 'then'
        ? undefined
        : ((target as Record<string | symbol, unknown>)[key] ??
          (async () => failure('internal', `${String(key)} is not faked here`))),
  }) as WalletService;
  return { open: vi.fn<OpenService>(() => service), service };
}

const PAID: PayAnswer = {
  ok: true,
  status: 200,
  status_text: 'OK',
  headers: { 'content-type': 'application/json' },
  body: '{"report":"ok"}',
  body_encoding: 'utf8',
  paid: [
    {
      payment_id: 'pay_01',
      scheme: 'exact',
      network: SOLANA_MAINNET,
      amount: '250000',
      source: 'own',
    },
  ],
  unsettled: [],
};

const SENT: SendAnswer = {
  ok: true,
  status: 'confirmed',
  chain: SOLANA_MAINNET,
  signature: SIGNATURE,
  signer: WALLET,
  to: PAYEE,
  mint: USDC_MINT_MAINNET,
  amount: '1500000',
  fee: '0',
  relay: null,
  fee_payer: WALLET,
  payment_id: null,
  message_sha256: 'ab'.repeat(32),
  effects: {
    token_out: [{ mint: USDC_MINT_MAINNET, amount: '1500000' }],
    lamports_out: '5001',
    fee_payer: WALLET,
  },
  why: null,
  tier: 'encrypted-file',
  hijack_bound: 'balance',
};

describe('agentpay pay', () => {
  it('hands the service its flags and prints its answer as one line that parses', async () => {
    writeFileSync(join(root, 'body.json'), '{"q":"ünïcode"}\n');
    const pays = vi.fn(async (_input: PayInput) => PAID);
    const { open } = fake({ pay: pays });

    const ran = await cli(
      [
        'pay',
        URL_,
        '--max-price',
        '0.25',
        '--header',
        'Accept: application/json',
        '--header',
        'X-Trace:1',
        '--header',
        'accept: text/plain',
        '--data',
        '@body.json',
        '--wallet',
        'solana',
      ],
      open,
    );

    expect(ran.exit).toBe(0);
    expect(ran.line).toEqual(PAID);
    expect(pays).toHaveBeenCalledWith({
      url: URL_,
      method: 'POST',
      maxPrice: '0.25',
      headers: { Accept: 'application/json, text/plain', 'X-Trace': '1' },
      body: '{"q":"ünïcode"}\n',
      wallet: 'solana',
    });
  });

  it('sends GET with no --data, and the --method given', async () => {
    const pays = vi.fn(async (_input: PayInput) => PAID);
    const { open } = fake({ pay: pays });

    expect((await cli(['pay', URL_, '--max-price', '1'], open)).exit).toBe(0);
    expect(pays.mock.calls[0]?.[0]).toEqual({ url: URL_, method: 'GET', maxPrice: '1' });
    await cli(['pay', URL_, '--max-price', '1', '--method', 'DELETE'], open);
    expect(pays.mock.calls[1]?.[0]).toMatchObject({ method: 'DELETE' });
  });

  it('answers exit 5 for an origin held for the owner, with its approval id', async () => {
    const held = failure(
      'x402_origin_unlisted',
      'https://pay.example.test is not in x402.origins: held for the wallet’s owner, who approves it in a terminal (approval ap_0123456789abcdef)',
      'ap_0123456789abcdef',
    );
    const { open } = fake({ pay: async () => held });

    const ran = await cli(['pay', URL_, '--max-price', '1'], open);

    const line = refused(ran, 5, 'x402_origin_unlisted');
    expect(line).toEqual(held);
    expect(ran.line.code).toBe('held');
  });

  it('keeps a failed payment’s rules and exits: insufficient funds 4, unreachable 1, refused 4, no offer 4', async () => {
    for (const [rule, exit] of [
      ['insufficient_funds', 4],
      ['payee_unreachable', 1],
      ['payee_refused', 4],
      ['no_payable_offer', 4],
    ] as const) {
      const { open } = fake({
        pay: async () => failure(rule, `${rule} at https://pay.example.test`),
      });
      refused(await cli(['pay', URL_, '--max-price', '1'], open), exit, rule);
    }
  });

  it('prints the payment ids a payee_refused line names, which the same Idempotency-Key re-sends', async () => {
    const line: FailureAnswer = {
      ...failure('payee_refused', 'https://pay.example.test answered payment pay_01 with HTTP 402'),
      payment_ids: ['pay_01'],
    };
    const { open } = fake({ pay: async () => line });

    const ran = await cli(
      ['pay', URL_, '--max-price', '1', '--header', 'Idempotency-Key: order-0001'],
      open,
    );

    expect(refused(ran, 4, 'payee_refused')).toEqual(line);
  });

  /** A refusal a payee's relay answered, as the wallet's `pay` writes it: `peer` beside the line. */
  const relayed = (): PayFailureAnswer => ({
    ...failure(
      'no_payable_offer',
      "https://pay.example.test offers nothing this wallet pays; Nothing was signed (offered: the payee's relay answered HTTP 422 SIMULATION_REVERTED)",
    ),
    peer: { status: 422, code: 'SIMULATION_REVERTED', detail: 'the swap reverted: pool too thin' },
  });

  it("prints the `peer` a relay's refusal of pay carries, the line held to pay's own schema", async () => {
    const line = relayed();
    const { open } = fake({ pay: async () => line });

    const ran = await cli(['pay', URL_, '--max-price', '1'], open);

    expect(ran.exit).toBe(4);
    expect(ran.line).toEqual(line);
    expect(PayFailureAnswerSchema.parse(ran.line)).toEqual(line);
    // The contract's own line is unchanged: it still reads no `peer`.
    expect(FailureAnswerSchema.safeParse(ran.line).success).toBe(false);
  });

  it('answers a pay line whose `peer` is out of its shape as internal, never prints it', async () => {
    const line = { ...relayed(), peer: { status: 422, code: 'X', detail: 'pool\u001b[2J thin' } };
    const { open } = fake({ pay: async () => line });

    const ran = await cli(['pay', URL_, '--max-price', '1'], open);

    expect(refused(ran, 1, 'internal')).toEqual(failure('internal', 'internal error'));
  });

  it("refuses a signer verb's failure line with a stray `peer`: the contract's strict line has none", async () => {
    const { open } = fake({
      address: async () => ({ ...relayed(), ...failure('usage', 'no such wallet') }),
    });

    const ran = await cli(['address'], open);

    expect(refused(ran, 1, 'internal')).toEqual(failure('internal', 'internal error'));
    expect(ran.text).not.toContain('peer');
  });

  it('cuts a body over the cap and says so: the wallet’s own pay behind the fake', async () => {
    const home = join(root, 'agentpay');
    mkdirSync(home, { recursive: true });
    const big = 'x'.repeat(MAX_BODY_BYTES + 1_000);
    const base: BaseHalf = {
      client: {} as BaseHalf['client'],
      signer: {
        address: '0x00000000000000000000000000000000000000a1',
        signTypedData: async () => {
          throw new Error('nothing is signed here');
        },
        signAuthorization: async () => {
          throw new Error('nothing is signed here');
        },
      },
    };
    const { open } = fake({
      pay: (input) =>
        pay(
          {
            vault: {
              get: () => {
                throw new Error('no wallet is read here');
              },
              active: () => undefined,
              successorOf: () => undefined,
            },
            policy: () => loadPolicy(home, {}),
            fetch: async () => {
              throw new Error('the paying fetch is built by createFetch here');
            },
            now: () => Date.now(),
            signTransaction: async () => failure('internal', 'nothing is signed here'),
            reader: () => {
              throw new Error('no chain is read here');
            },
            window: (caps) => new SpendWindow({ ...caps, file: join(home, 'spend.json') }),
            base: async () => base,
            store: () => new MemoryStore(),
            createFetch: () =>
              (async () =>
                new Response(big, {
                  status: 200,
                  headers: { 'content-type': 'text/plain' },
                })) as typeof globalThis.fetch,
          },
          input,
        ),
    });

    const ran = await cli(['pay', URL_, '--max-price', '1'], open);

    expect(ran.exit).toBe(0);
    expect(ran.line).toMatchObject({
      ok: true,
      status: 200,
      body_encoding: 'utf8',
      truncated: true,
      body_bytes: MAX_BODY_BYTES + 1_000,
      paid: [],
    });
    expect((ran.line.body as string).length).toBe(MAX_BODY_BYTES);
  });

  it('answers exit 4 no_payable_offer for a 402 it did not pay: x402 version 1, or nothing it can read', async () => {
    const home = join(root, 'agentpay');
    mkdirSync(home, { recursive: true });
    const BASE_PAYER = '0x00000000000000000000000000000000000000a1';
    const base: BaseHalf = {
      client: {} as BaseHalf['client'],
      signer: {
        address: BASE_PAYER,
        signTypedData: async () => {
          throw new Error('nothing is signed here');
        },
        signAuthorization: async () => {
          throw new Error('nothing is signed here');
        },
      },
    };
    /** The wallet's own `pay` and the SDK's paying fetch over a payee answering `answer()`. */
    const over = (answer: () => Response) => {
      const asked: (string | null)[] = [];
      const { open } = fake({
        pay: (input) =>
          pay(
            {
              vault: {
                get: () => {
                  throw new Error('no wallet is read here');
                },
                active: () => undefined,
                successorOf: () => undefined,
              },
              policy: () => loadPolicy(home, {}),
              fetch: async (request, init) => {
                asked.push(new Request(request, init).headers.get('payment-signature'));
                return answer();
              },
              now: () => Date.now(),
              signTransaction: async () => failure('internal', 'nothing is signed here'),
              reader: () => {
                throw new Error('no chain is read here');
              },
              window: (caps) => new SpendWindow({ ...caps, file: join(home, 'spend.json') }),
              base: async () => base,
              store: () => new MemoryStore(),
            },
            input,
          ),
      });
      return { open, asked };
    };
    const v1 = {
      x402Version: 1,
      error: 'X-PAYMENT header is required',
      accepts: [
        {
          scheme: 'exact',
          network: 'base-sepolia',
          maxAmountRequired: '10000',
          resource: URL_,
          payTo: '0x00000000000000000000000000000000000000b2',
          maxTimeoutSeconds: 60,
          asset: '0x036CbD53842c5426634e7929541eC2318f3dCF7e',
        },
      ],
    };

    const versioned = over(() => Response.json(v1, { status: 402 }));
    const one = refused(
      await cli(['pay', URL_, '--max-price', '1'], versioned.open),
      4,
      'no_payable_offer',
    );
    expect(one.why).toContain('https://pay.example.test offers nothing this wallet pays');
    expect(one.why).toContain('it asks to be paid by x402 version 1');
    expect(one.why).toContain('a version this wallet does not pay: it pays x402 version 2');
    expect(one.why).toContain(
      'it offers exact on base-sepolia in 0x036CbD53842c5426634e7929541eC2318f3dCF7e (10000 units)',
    );
    expect(one.why).toContain(`from ${BASE_PAYER}`);
    // What this wallet pays and that nothing was signed come before what the payee offered.
    expect(one.why).toContain(
      '. Nothing was signed (offered: it asks to be paid by x402 version 1',
    );
    expect(one.why).not.toContain(URL_);
    expect(versioned.asked).toEqual([null]);

    const unread = over(() => new Response('Payment Required', { status: 402 }));
    const none = refused(
      await cli(['pay', URL_, '--max-price', '1'], unread.open),
      4,
      'no_payable_offer',
    );
    expect(none.why).toContain(
      'the 402 carries nothing this wallet can read: no x402 PAYMENT-REQUIRED offer, and no x402 ' +
        'challenge in its body',
    );
    expect(none.why).toContain(
      '. Nothing was signed (offered: the 402 carries nothing this wallet can read',
    );
    expect(unread.asked).toEqual([null]);

    // Any other status is the payee's answer, handed back with nothing paid.
    const missing = over(() => Response.json(v1, { status: 404 }));
    const ran = await cli(['pay', URL_, '--max-price', '1'], missing.open);
    expect(ran.exit).toBe(0);
    expect(ran.line).toMatchObject({ ok: true, status: 404, paid: [], unsettled: [] });
  });

  it('refuses what argv gets wrong before the service is opened, repeating none of it', async () => {
    const { open } = fake({});
    const secret = `Bearer ${'s3cr3t'.repeat(8)}`;
    const cases: [string[], string][] = [
      [['pay', URL_], 'pay needs --max-price'],
      [['pay', '--max-price', '1'], 'exactly one argument'],
      [['pay', URL_, '--max-price', '1', '--max-price', '2'], '--max-price is given twice'],
    ];
    for (const [argv, says] of cases) {
      expect(refused(await cli(argv, open), 2, 'usage').why).toContain(says);
    }
    expect(open).not.toHaveBeenCalled();

    const opened: [string[], string][] = [
      [['pay', URL_, '--max-price', '1', '--header', secret], 'a --header given is not Name:value'],
      [
        ['pay', URL_, '--max-price', '1', '--header', `Bad Name: ${secret}`],
        'a --header given is not Name:value',
      ],
      [['pay', URL_, '--max-price', '1', '--data', secret], '--data takes @<file>'],
      [
        ['pay', URL_, '--max-price', '1', '--data', `@${'missing'.repeat(6)}.json`],
        'no file can be read at the path given',
      ],
    ];
    for (const [argv, says] of opened) {
      const ran = await cli(argv, open);
      expect(refused(ran, 2, 'usage').why).toContain(says);
      expect(ran.text).not.toContain('s3cr3t');
      expect(ran.text).not.toContain('missingmissing');
    }
  });

  it('refuses a --data file that is not UTF-8 text', async () => {
    writeFileSync(join(root, 'body.bin'), new Uint8Array([0xff, 0xfe, 0x00, 0x80]));
    const { open } = fake({});
    const ran = await cli(['pay', URL_, '--max-price', '1', '--data', '@body.bin'], open);
    expect(refused(ran, 2, 'usage').why).toContain('is not UTF-8 text');
  });

  it('lists pay and send in usage, --header as repeatable', () => {
    const text = usage();
    expect(text).toContain(
      'agentpay pay <url> --max-price <value> [--method <value>] [--header <value>]... [--data <value>]',
    );
    expect(text).toContain('agentpay send --to <value> --amount <value> [--chain <value>]');
  });
});

describe('agentpay send', () => {
  it('hands the service its flags and prints its answer as one line that parses', async () => {
    const sends = vi.fn(async (_input: SendInput) => SENT);
    const { open } = fake({ send: sends });

    const ran = await cli(['send', '--to', PAYEE, '--amount', '1.5'], open);

    expect(ran.exit).toBe(0);
    expect(ran.line).toEqual(SENT);
    expect(ran.line).toMatchObject({ signature: SIGNATURE, tier: 'encrypted-file' });
    expect(sends).toHaveBeenCalledWith({ to: PAYEE, amount: '1.5', chain: 'solana' });

    await cli(
      [
        'send',
        '--to',
        PAYEE,
        '--amount',
        '1.5',
        '--chain',
        SOLANA_MAINNET,
        '--relay',
        'https://relay.example.test',
        '--wallet',
        'solana',
        '--max-out',
        '1.6',
      ],
      open,
    );
    expect(sends.mock.calls[1]?.[0]).toEqual({
      to: PAYEE,
      amount: '1.5',
      chain: SOLANA_MAINNET,
      relay: 'https://relay.example.test',
      wallet: 'solana',
      maxOut: '1.6',
    });
  });

  it('answers exit 5 for a recipient held for the owner, and exit 4 for too little to send', async () => {
    const held = failure(
      'destination_needs_owner',
      'the recipient is not in send_to: held for the wallet’s owner (approval ap_00000000000000aa)',
      'ap_00000000000000aa',
    );
    const short = failure('insufficient_funds', 'this wallet holds too little USDC');
    let answer: FailureAnswer = held;
    const { open } = fake({ send: async () => answer });

    expect(
      refused(
        await cli(['send', '--to', PAYEE, '--amount', '1'], open),
        5,
        'destination_needs_owner',
      ).approval_id,
    ).toBe('ap_00000000000000aa');
    answer = short;
    refused(await cli(['send', '--to', PAYEE, '--amount', '1'], open), 4, 'insufficient_funds');
  });

  it('needs --to and --amount', async () => {
    const { open } = fake({});
    expect(refused(await cli(['send', '--amount', '1'], open), 2, 'usage').why).toContain(
      'send needs --to',
    );
    expect(refused(await cli(['send', '--to', PAYEE], open), 2, 'usage').why).toContain(
      'send needs --amount',
    );
    expect(open).not.toHaveBeenCalled();
  });
});

/**
 * Through `run()` over the real wallet service: on the command line the environment is the
 * caller's, the agent's own, so it only narrows. Make.fun's signed test rails are served from a
 * local Make.fun server's loopback origin, which every policy written here lists as standing in for
 * make.fun (a file for make.fun's own origin must be signed by make.fun's key once agentpay ships
 * it, and no test holds that key), and a JSON-RPC stub serves the fee's chain, at the public
 * mainnet endpoint unless a test names another.
 */
describe("on the CLI the caller's environment only narrows", () => {
  const USDC = 1_000_000n;
  const HIGH = { AGENTPAY_BUDGET_PER_CALL: '10000', AGENTPAY_BUDGET_PER_DAY: '10000' };
  const LOW = { AGENTPAY_BUDGET_PER_CALL: '1', AGENTPAY_BUDGET_PER_DAY: '5' };
  /** An RPC on this machine the policy may or may not list. */
  const OWN_RPC = 'http://127.0.0.1:43605';
  const LOCAL = '127.0.0.1';
  const LOCAL_ORIGIN = 'http://127.0.0.1:43612';
  const STAND_IN = { id: LOCAL, origin: LOCAL_ORIGIN, stands_in_for: 'make.fun' };
  const SIGN_TX = ['sign-transaction', '--chain', 'solana', '--origin', LOCAL_ORIGIN];
  const operator: OpenService = (options) =>
    openWalletService({ ...options, envOwner: 'operator' });
  /** Every refusal these runs print, for the check that none says how to lift itself. */
  const whys: string[] = [];

  let keys: MakefunKeys;
  let railsFile: string;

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

  interface Home {
    env: Record<string, string>;
    home: string;
    /** The RPC origins the service asked, in order. */
    rpcAsked: string[];
    chain: { state: MakefunChainState | undefined };
    cli(
      argv: readonly string[],
      stdin?: string,
      extra?: Record<string, string>,
      open?: OpenService,
    ): Promise<Ran>;
  }

  let homes = 0;
  /** A fresh home whose web is the local Make.fun server's rails and the RPC stub, at both RPC URLs. */
  function homeOf(): Home {
    const home = join(root, `caller-env-${homes++}`);
    const env = { AGENTPAY_HOME: home, HOME: join(root, 'user'), AGENTPAY_UNLOCK: 'file' };
    mkdirSync(env.HOME, { recursive: true });
    const chain: Home['chain'] = { state: undefined };
    const rpcAsked: string[] = [];
    const web = (async (input: Request | string | URL, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url === `${LOCAL_ORIGIN}${RAILS_WELL_KNOWN_PATH}`) return new Response(railsFile);
      const rpc = [MAINNET_RPC_URL, OWN_RPC].find((each) => url.startsWith(each));
      if (rpc === undefined) return new Response('', { status: 404 });
      rpcAsked.push(rpc);
      const request = JSON.parse(String(init?.body)) as {
        id: unknown;
        method: string;
        params: unknown[];
      };
      const context = { slot: 1 };
      const list = (request.params?.[0] ?? []) as string[];
      const accounts = (chain.state?.accounts ?? new Map()) as ReadonlyMap<
        string,
        AccountOwnerInfo
      >;
      const result = (value: unknown) =>
        Response.json({ jsonrpc: '2.0', id: request.id, result: value });
      switch (request.method) {
        case 'isBlockhashValid':
          return result({
            context,
            value: (chain.state?.blockhashes ?? []).includes(String(list)),
          });
        case 'getMultipleAccounts':
          return result({ context, value: list.map((a) => accountJson(accounts.get(a))) });
        case 'getBlockHeight':
          return result(300_000_000);
        case 'getSignatureStatuses':
          return result({ context, value: list.map(() => null) });
        default:
          return Response.json({
            jsonrpc: '2.0',
            id: request.id,
            error: { code: -32601, message: `${request.method} is not served here` },
          });
      }
    }) as typeof fetch;
    return {
      env,
      home,
      rpcAsked,
      chain,
      async cli(argv, stdin, extra = {}, open = openWalletService) {
        const writes: string[] = [];
        let stderr = '';
        const exit = await run(
          argv,
          {
            stdin: {
              isTTY: false,
              async *[Symbol.asyncIterator]() {
                if (stdin !== undefined) yield Buffer.from(stdin);
              },
            },
            stdout: (text) => {
              writes.push(text);
            },
            stderr: (text) => {
              stderr += text;
            },
            env: { ...env, ...extra },
            cwd: root,
            service: {
              userHome: env.HOME,
              keyring: async () => {
                throw new Error('no OS store in these tests');
              },
              fetch: web,
            },
          },
          open,
        );
        expect(writes, 'exactly one stdout line').toHaveLength(1);
        const text = writes[0] ?? '';
        const line = JSON.parse(text) as Record<string, unknown>;
        if (line.ok === false) whys.push(String(line.why));
        return { exit, text, stderr, line };
      },
    };
  }

  /**
   * A home with a wallet `wallet new` made (its policy the `{"v": 1}` it writes, then the local
   * Make.fun server listed), and its fee.
   */
  async function walletWithFee(amount: bigint): Promise<{ h: Home; wire: string }> {
    const h = homeOf();
    const made = await h.cli(['wallet', 'new', '--chain', 'solana']);
    expect(made.exit, made.text).toBe(0);
    expect(JSON.parse(readFileSync(policyPath(h.home), 'utf8'))).toEqual({ v: 1 });
    writePolicy(h, { v: 1 });
    const world = await makefunWorld({
      ...keys,
      wallet: { address: made.line.address } as unknown as MakefunKeys['wallet'],
    });
    const fee = entryFeeHousePaid(world, { amount });
    h.chain.state = fee.chain;
    return { h, wire: fee.wire };
  }

  /** Writes `policy` with the local Make.fun server listed as make.fun's stand-in, as the owner would. */
  function writePolicy(h: Home, policy: Record<string, unknown>): void {
    writeFileSync(
      policyPath(h.home),
      JSON.stringify({ ...policy, rails: { publishers: [STAND_IN] } }),
      { mode: 0o600 },
    );
  }

  beforeAll(async () => {
    keys = await makefunKeys();
    railsFile = (await testRails(keys, (p) => ({ ...p, id: LOCAL, origins: [LOCAL_ORIGIN] }))).file;
  });

  it("(1) the owner's caps of 25 and 100, both variables at 10000: a 50 USDC transfer is exit 7 over the owner's caps", async () => {
    const { h, wire } = await walletWithFee(50n * USDC);
    writePolicy(h, { v: 1, caps: { per_tx_usdc: '25', per_day_usdc: '100' } });
    const ran = await h.cli(SIGN_TX, wire, HIGH);
    const f = refused(ran, 7, 'over_budget');
    // Every cap's refusal says it in one order, the owner's step first: the setting the owner
    // wrote, then the limit it is over.
    expect(f.why).toContain(`caps.per_tx_usdc in ${policyPath(h.home)} sets the USDC one payment`);
    expect(f.why).toContain("the wallet owner's to change");
    expect(f.why).toContain('this wallet would send $50, above the per-payment limit $25');
    expect(f.why).not.toContain('budget');
    expect(f.why).not.toContain('default');
    // At the {"v": 1} policy nobody wrote a limit, and the caller's variables
    // (10000) still only narrow: the same transfer signs.
    writePolicy(h, { v: 1 });
    const open = await h.cli(SIGN_TX, wire, HIGH);
    expect(open.exit, open.text).toBe(0);
  }, 60_000);

  it('(2) the same wallet opened as the operator: the variables are its caps, and it signs', async () => {
    const { h, wire } = await walletWithFee(50n * USDC);
    const ran = await h.cli(SIGN_TX, wire, HIGH, operator);
    expect(ran.exit, ran.text).toBe(0);
    expect(ran.line).toMatchObject({ ok: true, rail: LOCAL });
  }, 60_000);

  it('(3) variables narrow where nobody set a limit, for the caller and the operator', async () => {
    const { h, wire } = await walletWithFee(3n * USDC);
    // With no variables it signs; 1 a call is below it, as the caller's and as the operator's.
    refused(await h.cli(SIGN_TX, wire, LOW), 7, 'over_budget');
    refused(await h.cli(SIGN_TX, wire, LOW, operator), 7, 'over_budget');
    const signed = await h.cli(SIGN_TX, wire);
    expect(signed.exit, signed.text).toBe(0);
  }, 60_000);

  it("caller: the variables are no operator's budget, so they give pay no Base half", async () => {
    const h = homeOf();
    // No wallet, and the variables with a Base RPC: as the operator's they would give Base a
    // budget; as the caller's nothing pays, and the refusal names the owner's field.
    const ran = await h.cli(
      ['pay', 'https://pay.example.test/report', '--max-price', '1'],
      undefined,
      {
        ...HIGH,
        AGENTPAY_BASE_RPC_URL: 'https://base.example.test',
      },
    );
    const f = refused(ran, 3, 'no_wallet');
    expect(f.why).toContain(`budget.per_tx_usdc and budget.per_day_usdc in ${policyPath(h.home)}`);
    expect(f.why).toContain("the wallet owner's to change");
  }, 60_000);

  it('(5) a caller RPC the policy does not list is exit 2 naming the field; listed, it is used', async () => {
    const { h, wire } = await walletWithFee(USDC);
    const own = { AGENTPAY_SOLANA_RPC_URL: OWN_RPC };
    const unlisted = refused(await h.cli(SIGN_TX, wire, own), 2, 'usage');
    expect(unlisted.why).toContain('AGENTPAY_SOLANA_RPC_URL');
    expect(unlisted.why).toContain(`rpc field for the chain, in ${policyPath(h.home)}`);
    expect(unlisted.why).toContain("the wallet owner's to change");
    expect(unlisted.why).not.toContain(OWN_RPC);
    refused(await h.cli(['status'], undefined, own), 2, 'usage');
    expect(h.rpcAsked).not.toContain(OWN_RPC);
    // The operator's environment is honoured as written.
    expect((await h.cli(SIGN_TX, wire, own, operator)).exit).toBe(0);
    expect(h.rpcAsked).toContain(OWN_RPC);

    // Listed by the owner, the caller's override is used; the public endpoint always is.
    writePolicy(h, { v: 1, rpc: { [SOLANA_MAINNET]: [OWN_RPC] } });
    h.rpcAsked.length = 0;
    const listed = await h.cli(SIGN_TX, wire, own);
    expect(listed.exit, listed.text).toBe(0);
    // The gate reads the listed override; the reader that proves a spend lapsed (the finalized
    // slot and the processed height before signing) reads only the owner's RPC, never a caller's
    // override: here the URL the owner listed first under rpc for the chain, since no solana.rpc
    // is set, which is it.
    expect(new Set(h.rpcAsked)).toEqual(new Set([OWN_RPC]));
    h.rpcAsked.length = 0;
    const builtin = await h.cli(SIGN_TX, wire, { AGENTPAY_SOLANA_RPC_URL: MAINNET_RPC_URL });
    expect(builtin.exit, builtin.text).toBe(0);
    // The gate reads the built-in default the caller named; the lapse reads stay on the owner's.
    expect(new Set(h.rpcAsked)).toEqual(new Set([MAINNET_RPC_URL, OWN_RPC]));
  }, 60_000);

  it("(5) a caller's Base RPC the policy does not list is exit 2 once a budget would use it", async () => {
    const { h } = await walletWithFee(USDC);
    writePolicy(h, { v: 1, budget: { per_tx_usdc: '1', per_day_usdc: '2' } });
    const base = { AGENTPAY_BASE_RPC_URL: 'https://base.example.test' };
    const argv = ['pay', 'https://pay.example.test/report', '--max-price', '1'];
    const f = refused(await h.cli(argv, undefined, base), 2, 'usage');
    expect(f.why).toContain('AGENTPAY_BASE_RPC_URL');
    expect(f.why).toContain('rpc field');
  }, 60_000);

  it('(6) no hold or refusal text holds a budget variable, a shell line or JSON', () => {
    expect(whys.length).toBeGreaterThanOrEqual(7);
    for (const why of whys) {
      for (const banned of ['AGENTPAY_BUDGET', 'export ', '{', '`']) {
        expect(why, `${banned} in: ${why}`).not.toContain(banned);
      }
    }
  });
});
