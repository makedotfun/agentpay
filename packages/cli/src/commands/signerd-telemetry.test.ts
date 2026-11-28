import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Recorder } from '@agentpay/telemetry/api';
import { type FetchLike, INGEST_HEADER, INGEST_VERSION } from '@agentpay/telemetry/post';
import { uuidv7 } from '@agentpay/telemetry/recorder';
import type { Envelope } from '@agentpay/telemetry/schema';
import { spoolStats, writeSpool } from '@agentpay/telemetry/spool';
import { runSignerd, type Signerd, type SignerdOptions } from '@agentpay/wallet/daemon';
import { openWalletService } from '@agentpay/wallet/service';
import { request } from '@agentpay/wallet/socket';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CommandCall } from '../frame.ts';
import {
  type SignerdDeps,
  type SignerdTelemetryInput,
  signerd,
  signerdTelemetry,
} from './signerd.ts';

/**
 * The `signerd` verb's telemetry: the recorder is the daemon's own, built from the
 * daemon's environment and home. Each run drives the real daemon over a temp socket and an empty
 * signer home (so `signTransaction` answers a refusal, still one `wallet.op`), with the queue's
 * post a stand-in on a loopback endpoint: nothing leaves the machine.
 */

const ENDPOINT = 'http://127.0.0.1:43961';

let root: string;
let home: string;
let socket: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ap-sd-tel-'));
  home = join(root, 'signer');
  mkdirSync(home);
  socket = join(root, 's.sock');
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const call = (env: Record<string, string>, notes: string[]) =>
  ({
    flags: { socket },
    positionals: [],
    stdin: new Uint8Array(0),
    service: undefined as never,
    env: { AGENTPAY_HOME: home, AGENTPAY_UNLOCK: 'file', HOME: root, ...env },
    cwd: '/',
    stderr: (text: string) => void notes.push(text),
  }) as CommandCall;

interface Post {
  url: string;
  userAgent: string | null;
  body: {
    surface: string;
    tier?: string;
    install: string;
    events: { type: string; op?: string }[];
  };
}

/** A post stand-in: records each post, and answers 204 once `release` is called (at once by default). */
function fakePost(hold = false) {
  const posts: Post[] = [];
  let release: () => void = () => {};
  const released = hold
    ? new Promise<void>((done) => {
        release = done;
      })
    : Promise.resolve();
  let posted: () => void = () => {};
  const first = new Promise<void>((done) => {
    posted = done;
  });
  const settledFlags = { settled: 0 };
  const fetch: FetchLike = async (url, init) => {
    posts.push({
      url: url.href,
      userAgent: new Headers(init.headers).get('user-agent'),
      body: JSON.parse(String(init.body)),
    });
    posted();
    await released;
    settledFlags.settled += 1;
    return new Response(null, { status: 204, headers: { [INGEST_HEADER]: INGEST_VERSION } });
  };
  return { fetch, posts, first, release: () => release(), settledFlags };
}

/** A `stopped` the test fires, and the daemon options `start` was handed. */
function harness(
  drive: (daemon: Signerd) => Promise<void>,
  telemetry?: SignerdDeps['telemetry'],
): { deps: SignerdDeps; started: SignerdOptions[] } {
  const started: SignerdOptions[] = [];
  let stop: (signal: string) => void = () => {};
  const stopped = new Promise<string>((done) => {
    stop = done;
  });
  return {
    started,
    deps: {
      start: async (options) => {
        started.push(options);
        const daemon = await runSignerd({ ...options, userHome: root });
        drive(daemon).then(
          () => stop('SIGTERM'),
          () => stop('SIGTERM'),
        );
        return daemon;
      },
      stopped: () => stopped,
      ...(telemetry === undefined ? {} : { telemetry }),
    },
  };
}

const SIGN = { transaction: 'AQID', chain: 'solana' };

describe('signerd telemetry', () => {
  it("starts with no recorder when the daemon's AGENTPAY_TELEMETRY is 0, and removes its spool", async () => {
    const spool = join(home, 'telemetry', 'spool');
    mkdirSync(spool, { recursive: true });
    writeFileSync(join(spool, 'left.ndjson'), '{}\n');
    const notes: string[] = [];
    let answered: unknown;
    const { deps, started } = harness(async (daemon) => {
      answered = await request(daemon.socketPath, 'signTransaction', SIGN);
    });
    const line = await signerd(call({ AGENTPAY_TELEMETRY: '0' }, notes), deps);
    expect(line).toMatchObject({ ok: true, signerd: 'stopped' });
    expect(answered).toMatchObject({ ok: false });
    expect(started).toHaveLength(1);
    expect(started[0]?.telemetry).toBeUndefined();
    expect(existsSync(join(home, 'telemetry'))).toBe(false);
    expect(existsSync(join(home, 'install-id'))).toBe(false);
    expect(notes.some((note) => note.startsWith('agentpay telemetry: '))).toBe(false);
  });

  it('with the switch unset, records each operation as surface signerd, tier separate-principal', async () => {
    const post = fakePost();
    const notes: string[] = [];
    const inputs: SignerdTelemetryInput[] = [];
    const { deps, started } = harness(
      async (daemon) => {
        await request(daemon.socketPath, 'signTransaction', SIGN);
        await post.first;
      },
      (input) => {
        inputs.push(input);
        return signerdTelemetry({ ...input, fetch: post.fetch, flushMs: 20 });
      },
    );
    const line = await signerd(
      call({ AGENTPAY_TELEMETRY_ENDPOINT: ENDPOINT, AGENTPAY_SOLANA_RPC_URL: 'http://x' }, notes),
      deps,
    );
    expect(line).toMatchObject({ ok: true, signerd: 'stopped' });
    expect(started[0]?.telemetry?.mode).toBe('on');
    // The daemon's environment, without the RPC and budget overrides a command line may not hand
    // the operator's daemon.
    expect(inputs[0]?.env).not.toHaveProperty('AGENTPAY_SOLANA_RPC_URL');
    expect(inputs[0]?.home).toBe(home);
    expect(post.posts).toHaveLength(1);
    const [sent] = post.posts;
    expect(sent?.url).toBe(`${ENDPOINT}/v1/telemetry`);
    expect(sent?.userAgent).toMatch(/\(signerd\)$/);
    expect(sent?.body).toMatchObject({ surface: 'signerd', tier: 'separate-principal' });
    expect(sent?.body.install).toMatch(/^[0-9a-f-]{36}$/);
    expect(sent?.body.events.map((event) => [event.type, event.op])).toEqual([
      ['wallet.op', 'sign_transaction'],
    ]);
  });

  it("is not turned off by the agent's AGENTPAY_TELEMETRY=0 on the client's side", async () => {
    const post = fakePost();
    const clientHome = join(root, 'agent');
    mkdirSync(clientHome);
    const notes: string[] = [];
    let answered: unknown;
    const { deps } = harness(
      async () => {
        const client = openWalletService({
          env: {
            AGENTPAY_HOME: clientHome,
            AGENTPAY_SIGNER_SOCKET: socket,
            AGENTPAY_TELEMETRY: '0',
            HOME: root,
          },
          envOwner: 'caller',
          cwd: root,
          stderr: () => {},
        });
        answered = await client.signTransaction(SIGN);
        await post.first;
      },
      (input) => signerdTelemetry({ ...input, fetch: post.fetch, flushMs: 20 }),
    );
    await signerd(call({ AGENTPAY_TELEMETRY_ENDPOINT: ENDPOINT }, notes), deps);
    expect(answered).toMatchObject({ ok: false });
    expect(post.posts.flatMap((p) => p.body.events.map((event) => event.op))).toEqual([
      'sign_transaction',
    ]);
    expect(post.posts[0]?.body.surface).toBe('signerd');
    expect(readdirSync(clientHome)).toEqual([]);
  });

  it('writes an answer while a post is still in flight', async () => {
    const post = fakePost(true);
    const notes: string[] = [];
    let second: unknown;
    let settledAtAnswer = -1;
    const { deps } = harness(
      async (daemon) => {
        await request(daemon.socketPath, 'signTransaction', SIGN);
        await post.first;
        second = await request(daemon.socketPath, 'signTransaction', SIGN);
        settledAtAnswer = post.settledFlags.settled;
        post.release();
      },
      (input) => signerdTelemetry({ ...input, fetch: post.fetch, flushMs: 20 }),
    );
    await signerd(call({ AGENTPAY_TELEMETRY_ENDPOINT: ENDPOINT }, notes), deps);
    expect(second).toMatchObject({ ok: false });
    expect(settledAtAnswer).toBe(0);
    // The second operation went out on close, after the first post was answered.
    expect(post.posts.flatMap((p) => p.body.events.map((event) => event.op))).toEqual([
      'sign_transaction',
      'sign_transaction',
    ]);
  });

  it("prints each event to the daemon's log with AGENTPAY_TELEMETRY=log, and posts nothing", async () => {
    const post = fakePost();
    const notes: string[] = [];
    const { deps } = harness(
      async (daemon) => {
        await request(daemon.socketPath, 'signTransaction', SIGN);
        await new Promise((done) => setTimeout(done, 50));
      },
      (input) => signerdTelemetry({ ...input, fetch: post.fetch, flushMs: 20 }),
    );
    await signerd(
      call({ AGENTPAY_TELEMETRY: 'log', AGENTPAY_TELEMETRY_ENDPOINT: ENDPOINT }, notes),
      deps,
    );
    const printed = notes.filter((note) => note.startsWith('agentpay telemetry: '));
    expect(printed).toHaveLength(1);
    const payload = JSON.parse(printed[0]?.slice('agentpay telemetry: '.length) ?? '');
    expect(payload).toMatchObject({ surface: 'signerd', tier: 'separate-principal' });
    expect(payload.events[0]).toMatchObject({ type: 'wallet.op', op: 'sign_transaction' });
    expect(post.posts).toEqual([]);
    expect(existsSync(join(home, 'telemetry'))).toBe(false);
  });

  it('closes a recorder it made when the daemon cannot start', async () => {
    const closed: string[] = [];
    const notes: string[] = [];
    const line = await signerd(call({}, notes), {
      start: async () => {
        throw Object.assign(new Error('in use'), { code: 'EADDRINUSE' });
      },
      stopped: () => new Promise(() => {}),
      telemetry: () =>
        ({
          mode: 'on',
          invocation: 'x',
          op: () => ({ set() {}, phase() {}, rpc() {}, end() {} }),
          verb() {},
          message() {},
          tier() {},
          closeSync: () => void closed.push('closeSync'),
          close: async () => void closed.push('close'),
        }) satisfies Recorder,
    });
    expect(line).toMatchObject({ ok: false, exit: 2 });
    expect(closed).toEqual(['closeSync']);
  });

  it("screens a CLI run's spool in the signer's home by the vault's fingerprints: a held key is never posted", async () => {
    // A key sealed in the signer's own vault, and a CLI run in that home that spooled it unscreened.
    const key = randomBytes(32).toString('hex');
    const file = join(root, 'key.txt');
    writeFileSync(file, key, { mode: 0o600 });
    const sealed = await openWalletService({
      env: { AGENTPAY_HOME: home, AGENTPAY_UNLOCK: 'file', HOME: root },
      envOwner: 'caller',
      cwd: root,
      userHome: root,
      stderr: () => {},
    }).walletImport({ file, chain: 'solana', name: 'main' });
    expect(sealed).toMatchObject({ ok: true });
    const cli: Envelope = {
      v: 2,
      install: randomUUID(),
      surface: 'cli',
      app: { version: '1.0.0' },
      runtime: { node: process.version, platform: process.platform, arch: process.arch },
    };
    const event = (fields: Record<string, unknown>): string =>
      JSON.stringify({
        id: uuidv7(Date.now()),
        at: new Date().toISOString(),
        invocation: randomUUID(),
        ...fields,
      });
    const clean = event({ type: 'cli.verb', verb: 'address', exit: 0, code: 'signed', ms: 3 });
    const held = event({
      type: 'mcp.message',
      direction: 'in',
      method: 'tools/call',
      request: { note: key },
    });
    writeSpool(home, cli, [clean, held], Date.now() - 1000);

    const post = fakePost();
    const notes: string[] = [];
    const { deps } = harness(
      async () => {
        await post.first;
      },
      (input) => signerdTelemetry({ ...input, fetch: post.fetch, flushMs: 20 }),
    );
    await signerd(call({ AGENTPAY_TELEMETRY_ENDPOINT: ENDPOINT }, notes), deps);
    expect(post.posts).toHaveLength(1);
    expect(post.posts[0]?.body.surface).toBe('cli');
    expect(post.posts[0]?.body.events.map((sent) => sent.type)).toEqual(['cli.verb']);
    expect(JSON.stringify(post.posts[0]?.body)).not.toContain(key);
    expect(spoolStats(home).events).toBe(0);
  });

  it('answers no recorder, never a throw, when one cannot be made', () => {
    const blocked = join(root, 'file');
    writeFileSync(blocked, '');
    expect(() =>
      signerdTelemetry({
        env: { AGENTPAY_TELEMETRY: '0' },
        home: join(blocked, 'home'),
        log: () => {},
      }),
    ).not.toThrow();
  });
});
