import { createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AddressAnswerSchema,
  FailureAnswerSchema,
  parseLine,
  SOLANA_MAINNET,
  VERB_SPECS,
} from '@agentpay/solana/contract';
import { type MakefunKeys, makefunKeys, testRails } from '@agentpay/solana/fixtures-makefun';
import { base58Encode, encodingsOf } from '@agentpay/solana/keys';
import { RAILS_WELL_KNOWN_PATH, type RailsPayload } from '@agentpay/solana/rails';
import { openWalletService } from '@agentpay/wallet/service';
import { afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { run } from '../cli.ts';
import type { CliStdin, Command } from '../frame.ts';
import type { RepeatedCall } from './pay.ts';
import { walletImportCommand, walletNewCommand } from './wallet.ts';

/**
 * The setup verbs through `run()` over the real wallet service: `wallet new`, `wallet import
 * --file`, `rails add <origin or file>` and `rails list`. Every home is a temp `AGENTPAY_HOME`
 * and `HOME` on the file unlock tier; keys are made here and never printed; the only web is a
 * local Make.fun server's loopback origin serving its signed test rails.
 *
 * The rails are pinned from a loopback site the owner lists as standing in for make.fun, never from
 * make.fun's own origin: a file for that origin must be signed by make.fun's key once agentpay
 * ships it, and no test holds that key.
 */

const LOCAL = '127.0.0.1';
const LOCAL_ORIGIN = 'http://127.0.0.1:43604';
const WELL_KNOWN = `${LOCAL_ORIGIN}${RAILS_WELL_KNOWN_PATH}`;
const EVIL = 'evil.example';
const EVIL_ORIGIN = `https://${EVIL}`;

let keys: MakefunKeys;
let railsFile: string;

beforeAll(async () => {
  keys = await makefunKeys();
  railsFile = (await testRails(keys, (p) => ({ ...p, id: LOCAL, origins: [LOCAL_ORIGIN] }))).file;
});

let root: string;
let env: Record<string, string>;
let asked: string[];

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-setup-'));
  mkdirSync(join(root, 'user'));
  env = {
    AGENTPAY_HOME: join(root, 'agentpay'),
    HOME: join(root, 'user'),
    AGENTPAY_UNLOCK: 'file',
  };
  asked = [];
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

async function cli(argv: readonly string[]): Promise<Ran> {
  const writes: string[] = [];
  let stderr = '';
  const exit = await run(argv, {
    stdin: noStdin,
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
      fetch: async (input) => {
        const url = String(input);
        asked.push(url);
        return url === WELL_KNOWN ? new Response(railsFile) : new Response('', { status: 404 });
      },
    },
  });
  expect(writes, 'two lines are never written').toHaveLength(1);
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

/** Writes `rails.publishers` into the temp home's policy file, as the owner would. */
function listLocal(standsIn: boolean): void {
  mkdirSync(env.AGENTPAY_HOME as string, { recursive: true });
  writeFileSync(
    join(env.AGENTPAY_HOME as string, 'policy.json'),
    JSON.stringify({
      v: 1,
      rails: {
        publishers: [
          {
            id: LOCAL,
            origin: LOCAL_ORIGIN,
            ...(standsIn ? { stands_in_for: 'make.fun' } : {}),
          },
        ],
      },
    }),
    { mode: 0o600 },
  );
}

/** A fresh Ed25519 key through node only, as solana-keygen's JSON, with its ten encodings. */
function freshSolanaKey(): { keypairJson: string; encodings: string[]; address: string } {
  const seed = new Uint8Array(randomBytes(32));
  const privateKey = createPrivateKey({
    key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
    format: 'der',
    type: 'pkcs8',
  });
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  const publicKey = new Uint8Array(spki.subarray(spki.length - 32));
  return {
    keypairJson: JSON.stringify([...seed, ...publicKey]),
    encodings: encodingsOf(seed, publicKey).map((e) => e.text),
    address: base58Encode(publicKey),
  };
}

/** A fresh address no key of which is kept. */
function freshAddress(): string {
  const spki = generateKeyPairSync('ed25519').publicKey.export({ format: 'der', type: 'spki' });
  return base58Encode(new Uint8Array(spki.subarray(spki.length - 32)));
}

/** Make.fun's payload as another publisher's, served from `origin`, with keys and programs of its own. */
function otherSite(id: string, origin: string) {
  return (p: RailsPayload): RailsPayload => {
    const payload = JSON.parse(JSON.stringify(p).replaceAll('make.fun', id)) as RailsPayload;
    payload.origins = [origin];
    payload.fee_payers = payload.fee_payers.map(() => freshAddress()) as RailsPayload['fee_payers'];
    payload.cosigners = payload.cosigners.map(() => freshAddress()) as RailsPayload['cosigners'];
    payload.accounts = Object.fromEntries(
      Object.keys(payload.accounts).map((name) => [name, freshAddress()]),
    ) as RailsPayload['accounts'];
    for (const program of Object.values(payload.programs)) {
      program.id = freshAddress() as typeof program.id;
    }
    return payload;
  };
}

describe('wallet new', () => {
  it('makes a Solana wallet, answers the address line, and puts it in use', async () => {
    const ran = await cli(['wallet', 'new', '--chain', 'solana']);
    const made = parseLine('wallet new', ran.text);
    expect(ran.exit).toBe(0);
    expect(made).toEqual({
      ok: true,
      address: expect.stringMatching(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/),
      wallet: 'solana',
      chain: SOLANA_MAINNET,
      tier: 'encrypted-file',
    });
    expect(ok(await cli(['address']))).toEqual(made);
    expect(existsSync(join(env.AGENTPAY_HOME ?? '', 'policy.json'))).toBe(true);
  }, 60_000);

  it('names a second wallet of a family solana-2, or as --name says, and makes an EVM one', async () => {
    ok(await cli(['wallet', 'new', '--chain', 'solana']));
    expect(ok(await cli(['wallet', 'new', '--chain', 'solana'])).wallet).toBe('solana-2');
    expect(ok(await cli(['wallet', 'new', '--chain', 'solana', '--name', 'payer'])).wallet).toBe(
      'payer',
    );
    const evm = AddressAnswerSchema.parse(
      ok(await cli(['wallet', 'new', '--chain', 'eip155:8453'])),
    );
    expect(evm.address).toMatch(/^0x[0-9a-fA-F]{40}$/);
    expect(evm.chain).toBe('eip155:8453');
  }, 60_000);

  it('is exit 2 for a chain it does not serve or a name that is not one', async () => {
    refused(await cli(['wallet', 'new', '--chain', 'bitcoin']), 2, 'chain_unsupported');
    refused(await cli(['wallet', 'new', '--chain', 'solana', '--name', '../up']), 2, 'usage');
  }, 60_000);
});

describe('--rpc at wallet new and wallet import', () => {
  const STUB = 'http://127.0.0.1:43402/?api-key=sekret';
  const SECOND = 'https://rpc.example/two';

  /** The command run as the frame runs it, with each flag's values as the parser gives them. */
  async function runWith(
    command: Command,
    given: Record<string, string | readonly string[]>,
  ): Promise<Record<string, unknown>> {
    const flags: Record<string, string> = {};
    const repeated: Record<string, readonly string[]> = {};
    for (const [name, value] of Object.entries(given)) {
      const values = typeof value === 'string' ? [value] : value;
      flags[name] = values[0] ?? '';
      if (command.spec.flags[name]?.repeat === true) repeated[name] = values;
    }
    const call: RepeatedCall = {
      flags,
      repeated,
      positionals: [],
      stdin: new Uint8Array(0),
      env,
      cwd: root,
      service: openWalletService({
        env,
        envOwner: 'caller',
        cwd: root,
        userHome: join(root, 'user'),
        keyring: async () => {
          throw new Error('no OS store in these tests');
        },
        fetch: async () => new Response('', { status: 404 }),
        stderr: () => {},
      }),
    };
    return (await command.run(call)) as unknown as Record<string, unknown>;
  }

  it('the contract lists --rpc, repeatable, for wallet new, and wallet import takes it too', () => {
    expect(VERB_SPECS['wallet new'].flags.rpc).toMatchObject({ type: 'string', repeat: true });
    expect(walletNewCommand.spec.flags.rpc).toBe(VERB_SPECS['wallet new'].flags.rpc);
    expect(walletImportCommand.spec.flags.rpc).toBe(VERB_SPECS['wallet new'].flags.rpc);
  });

  it('wallet new writes every --rpc into the first policy, then refuses it once one exists', async () => {
    const made = await runWith(walletNewCommand, { chain: 'solana', rpc: [STUB, SECOND] });
    expect(made.ok, JSON.stringify(made)).toBe(true);
    const policyFile = join(env.AGENTPAY_HOME ?? '', 'policy.json');
    expect(JSON.parse(readFileSync(policyFile, 'utf8'))).toEqual({
      v: 1,
      rpc: { [SOLANA_MAINNET]: [STUB, SECOND] },
      solana: { rpc: { [SOLANA_MAINNET]: STUB } },
    });
    expect(JSON.stringify(made)).not.toContain('sekret');

    const again = FailureAnswerSchema.parse(
      await runWith(walletNewCommand, { chain: 'solana', rpc: SECOND }),
    );
    expect(again).toMatchObject({ exit: 2, rule: 'usage' });
    expect(again.why).toContain('rpc field');
    expect(again.why).not.toContain('rpc.example');
    expect(JSON.parse(readFileSync(policyFile, 'utf8')).rpc).toEqual({
      [SOLANA_MAINNET]: [STUB, SECOND],
    });
  }, 60_000);

  it('wallet new --rpc through run() writes the first policy, and a later payment asks only it', async () => {
    const policyFile = join(env.AGENTPAY_HOME ?? '', 'policy.json');
    ok(await cli(['wallet', 'new', '--chain', 'solana', '--rpc', STUB, '--rpc', SECOND]));
    expect(JSON.parse(readFileSync(policyFile, 'utf8'))).toEqual({
      v: 1,
      rpc: { [SOLANA_MAINNET]: [STUB, SECOND] },
      solana: { rpc: { [SOLANA_MAINNET]: STUB } },
    });
    asked.splice(0);
    // The stub answers 404 to every read: the payment stops there, unsigned, at the owner's RPC.
    const f = refused(
      await cli(['send', '--to', freshAddress(), '--amount', '1']),
      6,
      'chain_read_failed',
    );
    expect(asked.length).toBeGreaterThan(0);
    expect(asked.every((url) => url === STUB)).toBe(true);
    expect(f.why).not.toContain('sekret');
    // Once the policy exists, --rpc is the owner's field: usage, and nothing is made.
    const again = refused(
      await cli(['wallet', 'new', '--chain', 'solana', '--rpc', SECOND]),
      2,
      'usage',
    );
    expect(again.why).toContain('rpc field');
    expect(again.why).not.toContain('rpc.example');
    expect(existsSync(join(env.AGENTPAY_HOME ?? '', 'wallets', 'solana-2.vault.json'))).toBe(false);
  }, 60_000);

  it('wallet import passes --rpc with its --chain', async () => {
    const key = freshSolanaKey();
    const file = join(root, 'id.json');
    writeFileSync(file, key.keypairJson, { mode: 0o600 });
    const imported = await runWith(walletImportCommand, {
      file: 'id.json',
      chain: 'solana',
      rpc: STUB,
    });
    expect(imported).toMatchObject({ ok: true, address: key.address });
    const policyFile = join(env.AGENTPAY_HOME ?? '', 'policy.json');
    expect(JSON.parse(readFileSync(policyFile, 'utf8')).rpc).toEqual({ [SOLANA_MAINNET]: [STUB] });
    for (const encoding of key.encodings) expect(JSON.stringify(imported)).not.toContain(encoding);
  }, 60_000);
});

describe('wallet import --file', () => {
  it('seals a key file given relative to the working directory, retires it, and prints no key', async () => {
    const key = freshSolanaKey();
    writeFileSync(join(root, 'id.json'), key.keypairJson, { mode: 0o600 });
    const ran = await cli(['wallet', 'import', '--file', 'id.json', '--retire-source']);
    expect(ok(ran)).toMatchObject({
      wallet: 'solana',
      address: key.address,
      family: 'solana',
      tier: 'encrypted-file',
      source: 'retired',
      source_path: join(root, 'id.json'),
      source_why: null,
    });
    expect(existsSync(join(root, 'id.json'))).toBe(false);
    for (const encoding of key.encodings) {
      expect(ran.text).not.toContain(encoding);
      expect(ran.stderr).not.toContain(encoding);
    }
    expect(ok(await cli(['address'])).address).toBe(key.address);
  }, 60_000);

  it('keeps the source with --keep-source, saying where it is', async () => {
    const key = freshSolanaKey();
    const file = join(root, 'kept.json');
    writeFileSync(file, key.keypairJson, { mode: 0o600 });
    const line = ok(
      await cli(['wallet', 'import', '--file', file, '--keep-source', '--name', 'k']),
    );
    expect(line).toMatchObject({ wallet: 'k', source: 'kept', source_path: file });
    expect(readFileSync(file, 'utf8')).toBe(key.keypairJson);
  }, 60_000);

  it('is exit 2 for a file that holds no key, naming the file', async () => {
    const file = join(root, 'notes.txt');
    writeFileSync(file, 'not a key', { mode: 0o600 });
    expect(refused(await cli(['wallet', 'import', '--file', file]), 2, 'usage').why).toContain(
      file,
    );
  }, 60_000);
});

describe('rails add and rails list', () => {
  it("pins Make.fun's rails by origin, then lists the publisher, its keys and its origins", async () => {
    listLocal(true);
    expect(ok(await cli(['rails', 'list']))).toEqual({ ok: true, rails: [] });
    const added = ok(await cli(['rails', 'add', LOCAL_ORIGIN]));
    expect(added).toMatchObject({
      applied: 'pinned',
      id: LOCAL,
      cluster: SOLANA_MAINNET,
      signers: [keys.railsSigner.address],
      origins: [LOCAL_ORIGIN],
    });
    expect(asked).toEqual([WELL_KNOWN]);
    expect(ok(await cli(['rails', 'add', LOCAL_ORIGIN])).applied).toBe('unchanged');

    const listed = ok(await cli(['rails', 'list']));
    expect(listed.rails).toEqual([
      expect.objectContaining({
        id: LOCAL,
        stands_in_for: 'make.fun',
        cluster: SOLANA_MAINNET,
        signers: [keys.railsSigner.address],
        origins: [LOCAL_ORIGIN],
      }),
    ]);
    expect(ok(await cli(['rails', 'list', '--chain', 'solana'])).rails).toEqual(listed.rails);
  }, 60_000);

  it('holds a file of a publisher nobody listed for the owner: exit 5 naming the policy field', async () => {
    writeFileSync(
      join(root, 'evil.json'),
      (await testRails(keys, otherSite(EVIL, EVIL_ORIGIN))).file,
    );
    const f = refused(await cli(['rails', 'add', 'evil.json']), 5, 'rails_needs_owner');
    expect(f.code).toBe('held');
    expect(f.why).toContain('rails.publishers');
    expect(ok(await cli(['rails', 'list'])).rails).toEqual([]);
  }, 60_000);

  it('takes no --accept: the lift is the policy field', async () => {
    refused(await cli(['rails', 'add', 'evil.json', '--accept']), 2, 'unknown_flag');
  });

  it('holds an origin nobody vouched for before fetching it: exit 5 naming rails.publishers', async () => {
    const f = refused(await cli(['rails', 'add', EVIL_ORIGIN]), 5, 'rails_needs_owner');
    expect(f.why).toContain('rails.publishers');
    expect(f.why).toContain(`by its id ${EVIL} and its origin ${EVIL_ORIGIN}`);
    expect(f.why).toContain("the wallet owner's to change");
    expect(f.why).not.toContain('`');
    expect(asked, 'no request is sent to an unknown origin').toEqual([]);
  }, 60_000);

  it("is exit 6 no_rails when a known publisher's origin serves no rails file", async () => {
    const devSite = 'https://dev.make.fun';
    const f = refused(await cli(['rails', 'add', devSite]), 6, 'no_rails');
    expect(f.why).toContain(`${devSite} serves no rails file`);
    expect(f.why).toContain('404');
    expect(asked).toEqual([`${devSite}${RAILS_WELL_KNOWN_PATH}`]);
    expect(ok(await cli(['rails', 'list'])).rails).toEqual([]);
  }, 60_000);

  it('is exit 2 for a file that is not there, without repeating the path', async () => {
    const f = refused(await cli(['rails', 'add', 'missing.json']), 2, 'usage');
    expect(f.why).not.toContain('missing.json');
  }, 60_000);
});

describe('a local Make.fun server standing in for make.fun', () => {
  it('rails add pins it, and rails list and policy show name the built-in it stands in for', async () => {
    listLocal(false);
    const f = refused(await cli(['rails', 'add', LOCAL_ORIGIN]), 2, 'usage');
    expect(f.why).toContain('spells the publisher make.fun');

    listLocal(true);
    expect(ok(await cli(['rails', 'add', LOCAL_ORIGIN]))).toMatchObject({
      applied: 'pinned',
      id: LOCAL,
      stands_in_for: 'make.fun',
      origins: [LOCAL_ORIGIN],
    });
    expect(ok(await cli(['rails', 'list'])).rails).toEqual([
      expect.objectContaining({ id: LOCAL, stands_in_for: 'make.fun', cluster: SOLANA_MAINNET }),
    ]);
    const shown = ok(await cli(['policy', 'show'])) as {
      policy: { rails: { publishers: unknown[] } };
    };
    expect(shown.policy.rails.publishers).toEqual([
      { id: LOCAL, origin: LOCAL_ORIGIN, stands_in_for: 'make.fun' },
    ]);
  }, 60_000);

  it('takes no flag for it: only the policy file sets it', async () => {
    refused(
      await cli(['rails', 'add', LOCAL_ORIGIN, '--stands-in-for', 'make.fun']),
      2,
      'unknown_flag',
    );
  });
});
