import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import { chmodSync, linkSync, lstatSync, readdirSync, type Stats, unlinkSync } from 'node:fs';
import { connect, createServer, type Server, type Socket } from 'node:net';
import { basename, dirname, join, resolve } from 'node:path';
import { ExpectSchema, type FailureAnswer, failure } from '@agentpay/solana/contract';
import type { Recorder } from '@agentpay/telemetry/api';
import { type LockWait, withFileLock } from '@agentpay/telemetry/file-lock';
import { z } from 'zod';
import type {
  AddressInput,
  Outcome,
  PayInput,
  RailsListInput,
  SendInput,
  SignMessageInput,
  SignTransactionInput,
  WalletService,
} from './api.ts';
import { WalletError } from './api.ts';
import { type FingerprintMatcher, loadMatcher } from './fingerprints.ts';
import {
  type LocalWalletServiceOptions,
  openLocalWalletService,
  type WalletServiceOptions,
} from './service.ts';
import {
  OWNER_METHODS,
  ownerOnlyWhy,
  type ScanChunkAnswer,
  SIGNER_METHODS,
  SIGNER_REQUEST_MAX_BYTES,
  type SignerMethod,
} from './socket.ts';
import type { Env } from './unlock.ts';

/**
 * `@agentpay/wallet/daemon`: the signer daemon of the separate-principal tier. It
 * runs as its own user (`agentpay-signer`, `agentpay signerd`), over that user's `AGENTPAY_HOME`,
 * and serves the `WalletService` operations that need the key, the policy or the window to the
 * agent's user through a Unix socket (mode 0660, the clients' group): `address`, `signMessage`,
 * `signTransaction`, `pay`, `send`, `status`, `scan`, `walletList`, `approvalsList`, and the
 * read-only `policyShow` and `railsList`.
 *
 * - One JSON line per request (`{"method": M, "params": P}`, at most 1 MiB before its newline) and
 *   one per answer, in order on each connection. An oversized request is answered as a usage
 *   failure and its connection closed.
 * - Every signature runs in turn (the one inside each `pay` and `send` too), so the spend window
 *   judges one signature at a time.
 * - `scan` takes one chunk of a file's bytes, never a path: the daemon opens no path a client names
 *   (the files are the agent's user's; this user cannot read them). It matches the chunk against
 *   the vault's fingerprints, read fresh for each chunk, and answers the wallets and encodings
 *   found, never a key byte, an offset or the chunk. It keeps nothing between chunks, writes them
 *   nowhere, and does not take the signing turn (`socket.ts` walks the files and chunks them).
 * - It never serves a wallet made, imported, put in use, exported or discovered, a rails pin, a
 *   policy change, an approval or a deny, or a plaintext source retired: those are the signer's own
 *   user's, in its own process. Node reads no peer credentials off a socket, so the daemon serves
 *   no one an owner's act, the signer's user included.
 * - Every answer that names a tier names `separate-principal`, and every one that carries a
 *   `hijack_bound` (the signing verbs', `send`'s, `status`'s wallets) names `policy`: an agent
 *   with a shell as its own user reaches neither the key, nor the policy, nor the ledger. An
 *   answer gains no member it does not have in process: the contract's `address` line is
 *   `tier` alone.
 * - A note the service writes while it answers a request (a retired wallet's `address`, or where a
 *   retired wallet's claim proceeds wait) goes to the daemon's own standard error, its log, and
 *   rides that request's answer to the client in the socket's envelope,
 *   `{"answer": A, "notes": [...]}` (`socket.ts`), which shows it. Each request's notes are its
 *   own, however many are answered at once. A note in which the vault's fingerprints find a held
 *   key, or that cannot be checked for one, is sent as {@link NOTE_WITHHELD} instead.
 * - With `telemetry`, each operation the service answers is one `wallet.op` of the daemon's own
 *   recorder (its home's install id, surface `signerd`); a `scan` chunk, a refused method and a
 *   request that does not parse are none. Nothing of it travels on the socket: the requests are
 *   strict objects an older daemon would refuse an extra member in, so no request or answer
 *   changes, and the daemon's events share no id with the client's. The recorder's sink posts on
 *   its own timer, never on the signing turn.
 */

export interface SignerdOptions {
  /** The signer's `AGENTPAY_HOME`: the vault, the unlock secret, the policy, the window. */
  home: string;
  /**
   * Where to listen. A stale socket there is replaced; a live one, or any other file, refuses.
   * `<socketPath>.lock` is held while a start or a stop puts the socket in place or removes it.
   */
  socketPath: string;
  /** The daemon's own environment (its unlock, RPC and budget variables); default `process.env`. */
  env?: Env;
  fetch?: WalletServiceOptions['fetch'];
  now?: WalletServiceOptions['now'];
  userHome?: WalletServiceOptions['userHome'];
  keyring?: WalletServiceOptions['keyring'];
  keyringModule?: WalletServiceOptions['keyringModule'];
  /** The daemon's log: every note its service writes; default standard error. */
  stderr?: WalletServiceOptions['stderr'];
  /**
   * Opens the service the daemon answers over, from the options it opens its own with (their
   * `stderr` writes the log and collects each request's notes); default `openLocalWalletService`.
   * Tests name a stand-in.
   */
  openService?: (options: LocalWalletServiceOptions) => WalletService;
  /**
   * The daemon's telemetry, made by its process entry (the `signerd` verb) and handed to the
   * service it opens, so each operation it answers runs inside one `wallet.op`. `close()` closes
   * it once the socket is gone. Absent, nothing is recorded.
   */
  telemetry?: Recorder;
}

/** What the socket sends in place of a note it cannot show holds no key. */
export const NOTE_WITHHELD =
  "the signer daemon withheld a note of this answer: it could not show the note held none of the vault's keys";

export interface Signerd {
  readonly socketPath: string;
  /**
   * Stops listening, drops open connections and removes the socket while the one at its path is
   * still this daemon's own (another daemon's socket there is left), then awaits the telemetry's
   * close (its last post, bounded by the sink's own abort). Never rejects.
   */
  close(): Promise<void>;
}

/** The socket's mode: the daemon's user and the clients' group read and write; others nothing. */
export const SIGNER_SOCKET_MODE = 0o660;

const optionalText = z.string().optional();
const PARAMS = {
  address: z.strictObject({ chain: optionalText, wallet: optionalText }),
  signMessage: z.strictObject({
    bytes: z.base64(),
    chain: z.string(),
    wallet: optionalText,
    origin: optionalText,
    keepTrailingNewline: z.boolean().optional(),
  }),
  signTransaction: z.strictObject({
    transaction: z.string(),
    chain: z.string(),
    encoding: optionalText,
    wallet: optionalText,
    origin: optionalText,
    maxOut: optionalText,
    expect: ExpectSchema.optional(),
    expectMessageSha256: optionalText,
    allowAdd: z.array(z.string()).optional(),
  }),
  pay: z.strictObject({
    url: z.string(),
    method: z.string(),
    headers: z.record(z.string(), z.string()).optional(),
    body: optionalText,
    maxPrice: z.string(),
    wallet: optionalText,
  }),
  send: z.strictObject({
    to: z.string(),
    amount: z.string(),
    chain: z.string(),
    wallet: optionalText,
    relay: optionalText,
    maxOut: optionalText,
  }),
  scan: z.strictObject({ bytes: z.base64(), atStart: z.boolean(), atEnd: z.boolean() }),
  railsList: z.strictObject({ chain: optionalText }),
  none: z.strictObject({}).optional(),
} as const;

const RequestSchema = z.strictObject({ method: z.string(), params: z.unknown().optional() });

/** Starts the daemon; resolves once it listens on `socketPath` with mode 0660. */
export async function runSignerd(options: SignerdOptions): Promise<Signerd> {
  const home = resolve(options.home);
  const socketPath = resolve(options.socketPath);
  let tail: Promise<unknown> = Promise.resolve();
  const serialize = <T>(task: () => Promise<T>): Promise<T> => {
    const run = tail.then(task, task);
    tail = run.catch(() => undefined);
    return run;
  };
  const env: Env = { ...(options.env ?? process.env), AGENTPAY_HOME: home };
  const log = options.stderr ?? ((line: string) => void process.stderr.write(`${line}\n`));
  // The notes of the request being answered: each request runs in its own store, which the
  // service's continuations carry (the signing turn's too), so no request sees another's.
  const requestNotes = new AsyncLocalStorage<string[]>();
  const open = options.openService ?? openLocalWalletService;
  // The daemon's environment is the signer user's own, the operator's.
  const service = open({
    env,
    envOwner: 'operator',
    cwd: home,
    serialize,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
    ...(options.now === undefined ? {} : { now: options.now }),
    ...(options.userHome === undefined ? {} : { userHome: options.userHome }),
    ...(options.keyring === undefined ? {} : { keyring: options.keyring }),
    ...(options.keyringModule === undefined ? {} : { keyringModule: options.keyringModule }),
    ...(options.telemetry === undefined ? {} : { telemetry: options.telemetry }),
    stderr: (line) => {
      log(line);
      requestNotes.getStore()?.push(line);
    },
  });
  const answer = async (line: string): Promise<object> => {
    const notes: string[] = [];
    const answered = await requestNotes.run(notes, () =>
      answerLine(service, home, socketPath, line),
    );
    return notes.length === 0 ? answered : { answer: answered, notes: sentNotes(home, notes) };
  };

  const connections = new Set<Socket>();
  const server = createServer((conn) => {
    connections.add(conn);
    conn.on('close', () => connections.delete(conn));
    serveConnection(conn, answer);
  });
  // Probe, removal and listen run under the socket's own lock, so two daemons starting together
  // never each remove the other's socket: the second finds the first's live and refuses.
  const socketLock = socketPath + SOCKET_LOCK_SUFFIX;
  const own = await withFileLock(socketLock, socketLockWait(socketPath), () =>
    listenAt(server, socketPath),
  );

  const telemetry = options.telemetry;
  return {
    socketPath,
    close: async () => {
      await new Promise<void>((done) => {
        server.close(() => done());
        for (const conn of connections) conn.destroy();
      });
      await removeOwnSocket(socketPath, own);
      if (telemetry === undefined) return;
      try {
        await telemetry.close();
      } catch {
        // Telemetry never fails the daemon's stop.
      }
    },
  };
}

/**
 * Reads request lines off one connection and writes each answer in order. A line over the limit
 * is answered as a usage failure, and the connection ends.
 */
function serveConnection(conn: Socket, answer: (line: string) => Promise<object>): void {
  let pending: Buffer[] = [];
  let size = 0;
  let refused = false;
  let queue: Promise<void> = Promise.resolve();
  const reply = (line: string) => {
    queue = queue.then(async () => {
      const answered = await answer(line);
      let text: string;
      try {
        text = JSON.stringify(answered);
      } catch {
        text = JSON.stringify(failure('internal', 'internal error'));
      }
      if (!conn.destroyed) conn.write(`${text}\n`);
    });
  };
  const oversize = () => {
    refused = true;
    pending = [];
    queue = queue.then(() => {
      if (conn.destroyed) return;
      const line = failure(
        'usage',
        `the request is over the signer's ${SIGNER_REQUEST_MAX_BYTES}-byte limit for one request`,
      );
      conn.end(`${JSON.stringify(line)}\n`);
    });
  };
  conn.on('error', () => {
    // A client that went away: nothing to answer.
  });
  conn.on('data', (chunk: Buffer) => {
    if (refused) return;
    let start = 0;
    for (;;) {
      const newline = chunk.indexOf(0x0a, start);
      const piece = chunk.subarray(start, newline === -1 ? chunk.length : newline);
      if (size + piece.length > SIGNER_REQUEST_MAX_BYTES) {
        oversize();
        return;
      }
      if (newline === -1) {
        if (piece.length > 0) {
          pending.push(piece);
          size += piece.length;
        }
        return;
      }
      const line = Buffer.concat([...pending, piece]).toString('utf8');
      pending = [];
      size = 0;
      if (line.trim() !== '') reply(line);
      start = newline + 1;
    }
  });
}

/** One request line's answer, never a throw. */
async function answerLine(
  service: WalletService,
  home: string,
  socketPath: string,
  line: string,
): Promise<object> {
  let json: unknown;
  try {
    json = JSON.parse(line);
  } catch {
    return failure('usage', 'the request is not a JSON line');
  }
  const parsed = RequestSchema.safeParse(json);
  if (!parsed.success) {
    return failure('usage', 'the request is not {"method": ..., "params": ...}');
  }
  const { method, params } = parsed.data;
  if ((OWNER_METHODS as readonly string[]).includes(method)) {
    return failure('usage', ownerOnlyWhy(method, socketPath));
  }
  if (!(SIGNER_METHODS as readonly string[]).includes(method)) {
    return failure(
      'usage',
      `the signer serves no such method; it serves ${SIGNER_METHODS.join(', ')}`,
    );
  }
  try {
    const answer = await dispatch(service, home, method as SignerMethod, params);
    return separatePrincipal(method as SignerMethod, answer);
  } catch (error) {
    if (error instanceof WalletError) return failure(error.rule, error.message);
    return failure('internal', 'internal error');
  }
}

/** The params checked for the method's shape (a refusal names the field, never its value). */
function paramsOf<S extends z.ZodType>(
  method: SignerMethod,
  schema: S,
  params: unknown,
): z.output<S> {
  const parsed = schema.safeParse(params);
  if (parsed.success) return parsed.data;
  const fields = [
    ...new Set(parsed.error.issues.map((issue) => issue.path.join('.') || 'params')),
  ].join(', ');
  throw new WalletError('USAGE', `${method}: ${fields} is not what it takes`);
}

async function dispatch(
  service: WalletService,
  home: string,
  method: SignerMethod,
  params: unknown,
): Promise<Outcome<{ ok: true }>> {
  switch (method) {
    case 'address':
      return service.address(paramsOf(method, PARAMS.address, params ?? {}) as AddressInput);
    case 'signMessage': {
      const p = paramsOf(method, PARAMS.signMessage, params);
      const { bytes, ...rest } = p;
      return service.signMessage({
        ...(rest as Omit<SignMessageInput, 'bytes'>),
        bytes: new Uint8Array(Buffer.from(bytes, 'base64')),
      });
    }
    case 'signTransaction':
      return service.signTransaction(
        paramsOf(method, PARAMS.signTransaction, params) as SignTransactionInput,
      );
    case 'pay':
      return service.pay(paramsOf(method, PARAMS.pay, params) as PayInput);
    case 'send':
      return service.send(paramsOf(method, PARAMS.send, params) as SendInput);
    case 'scan':
      return scanChunk(home, paramsOf(method, PARAMS.scan, params));
    case 'railsList':
      return service.railsList(paramsOf(method, PARAMS.railsList, params ?? {}) as RailsListInput);
    case 'status':
      paramsOf(method, PARAMS.none, params);
      return service.status();
    case 'walletList':
      paramsOf(method, PARAMS.none, params);
      return service.walletList();
    case 'approvalsList':
      paramsOf(method, PARAMS.none, params);
      return service.approvalsList();
    case 'policyShow':
      paramsOf(method, PARAMS.none, params);
      return service.policyShow();
  }
}

/**
 * One chunk of a client's file matched against the vault under `home`: each wallet and encoding
 * found once, in the order first found. The chunk's bytes are zeroed once read as text.
 */
function scanChunk(
  home: string,
  chunk: { bytes: string; atStart: boolean; atEnd: boolean },
): ScanChunkAnswer {
  const matcher = loadMatcher(home);
  const bytes = Buffer.from(chunk.bytes, 'base64');
  const text = bytes.toString('latin1');
  bytes.fill(0);
  const found = new Map<string, { wallet: string; encoding: string }>();
  for (const span of matcher.find(text, { atStart: chunk.atStart, atEnd: chunk.atEnd })) {
    const key = `${span.wallet}\u0000${span.encoding}`;
    if (!found.has(key)) found.set(key, { wallet: span.wallet, encoding: span.encoding });
  }
  return { ok: true, wallets: matcher.wallets, hits: [...found.values()] };
}

/**
 * One request's notes as the socket sends them: each matched against the fingerprints of the vault
 * under `home`, read fresh, and one that holds a key, or every one when the vault's fingerprints
 * cannot be read, sent as {@link NOTE_WITHHELD}. The log has them as written.
 */
function sentNotes(home: string, notes: readonly string[]): string[] {
  let matcher: FingerprintMatcher | undefined;
  try {
    matcher = loadMatcher(home);
  } catch {
    matcher = undefined;
  }
  return notes.map((note) => {
    try {
      return matcher !== undefined && matcher.find(note).length === 0 ? note : NOTE_WITHHELD;
    } catch {
      return NOTE_WITHHELD;
    }
  });
}

const TIER = { tier: 'separate-principal', hijack_bound: 'policy' } as const;

/**
 * An answer as this tier prints it: every `tier` the separate principal's, its `hijack_bound`
 * (`policy`) only where the answer has one, so each line keeps its schema's members (the
 * contract's `address` line is `tier` alone; the signing verbs' and `send`'s carry the bound), and
 * `status` without the balance-bound tiers' note (the policy, the ledger and the unlock secret are
 * out of the agent's reach here).
 */
function separatePrincipal(method: SignerMethod, answer: Outcome<{ ok: true }>): object {
  if (answer.ok !== true) return answer as FailureAnswer;
  const line = ofThisTier({ ...answer });
  if (method === 'status') {
    const wallets = line.wallets;
    if (Array.isArray(wallets)) {
      line.wallets = wallets.map((wallet: Record<string, unknown>) => ofThisTier({ ...wallet }));
    }
    line.note = null;
  }
  return line;
}

/** `line` with a `tier` it names set to this tier's, and a `hijack_bound` it has to its bound. */
function ofThisTier(line: Record<string, unknown>): Record<string, unknown> {
  if (typeof line.tier !== 'string') return line;
  line.tier = TIER.tier;
  if ('hijack_bound' in line) line.hijack_bound = TIER.hijack_bound;
  return line;
}

/**
 * `<socket>.lock` (`@agentpay/telemetry/file-lock`): held across a start's probe, removal of a
 * stale socket and listen, and across a stop's removal of its own socket, so no daemon removes a
 * socket another daemon is putting in place or listening on.
 */
const SOCKET_LOCK_SUFFIX = '.lock';
/** How long a start or a stop waits for another daemon's start or stop on the same socket. */
const SOCKET_LOCK_WAIT_MS = 5_000;
/** A socket lock judged by its age (no pid of this host in it) older than this is stale. */
const SOCKET_LOCK_STALE_MS = 10_000;

function socketLockWait(socketPath: string): LockWait {
  return {
    staleMs: SOCKET_LOCK_STALE_MS,
    waitMs: SOCKET_LOCK_WAIT_MS,
    refuse: ({ path, words }) =>
      new WalletError(
        'CONFIG',
        `the signer socket ${socketPath}'s lock ${path} has been held for over ` +
          `${SOCKET_LOCK_WAIT_MS} ms ${words}`,
      ),
  };
}

/** The name a start binds its socket under before it puts it at the socket's path. */
const BIND_SUFFIX = /^\.[0-9a-f]{8}$/;

/**
 * Binds the server's socket and puts it at `path`; answers the socket's stat, the one `close`
 * removes. Run under the socket's lock. The socket is bound under a name of its own beside `path`
 * (`<socket>.<8 hex>`) and then linked at `path`, never over a file there, and that name removed:
 * the server's own close removes the name it was bound under, never what is at `path` by then.
 */
async function listenAt(server: Server, path: string): Promise<Stats> {
  removeLeftBinds(path);
  await clearStale(path);
  const bind = `${path}.${randomBytes(4).toString('hex')}`;
  await listen(server, bind);
  let own: Stats;
  try {
    chmodSync(bind, SIGNER_SOCKET_MODE);
    linkSync(bind, path);
    own = lstatSync(path);
  } catch (error) {
    // The server's close removes the bound name.
    await new Promise<void>((done) => server.close(() => done()));
    const code = (error as NodeJS.ErrnoException).code ?? 'error';
    throw new WalletError(
      'CONFIG',
      code === 'EEXIST'
        ? `${path} appeared while the signer daemon started: it listens only where nothing else is`
        : `${path}: ${code}`,
    );
  }
  try {
    unlinkSync(bind);
  } catch {
    // Left: the server's close removes it, and a later start removes what a killed one left.
  }
  return own;
}

/**
 * Removes the sockets a start killed between its bind and its link left beside `path`. Run under
 * the socket's lock, where no other start is between the two.
 */
function removeLeftBinds(path: string): void {
  const dir = dirname(path);
  const name = basename(path);
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(name) || !BIND_SUFFIX.test(entry.slice(name.length))) continue;
    const left = join(dir, entry);
    try {
      if (lstatSync(left).isSocket()) unlinkSync(left);
    } catch {
      // Gone meanwhile, or not this user's to remove: the start goes on.
    }
  }
}

/**
 * Removes the socket at `path` only while it is the one this daemon put there (`own`), under the
 * socket's lock; another daemon's socket there is left. Never throws: a stop that cannot take the
 * lock leaves the socket, which the next start finds dead and removes.
 */
async function removeOwnSocket(path: string, own: Stats): Promise<void> {
  try {
    await withFileLock(path + SOCKET_LOCK_SUFFIX, socketLockWait(path), () => {
      let there: Stats;
      try {
        there = lstatSync(path);
      } catch {
        return;
      }
      if (there.dev === own.dev && there.ino === own.ino) unlinkSync(path);
    });
  } catch {
    // Left for the next start.
  }
}

/**
 * Removes a socket at `path` nothing answers on, the one it probed only; refuses a live one or any
 * other file. Run under the socket's lock.
 */
async function clearStale(path: string): Promise<void> {
  let probed: Stats;
  try {
    probed = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new WalletError('CONFIG', `${path}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
  }
  if (!probed.isSocket()) {
    throw new WalletError(
      'CONFIG',
      `${path} is there and is no socket: the signer daemon listens only where nothing else is`,
    );
  }
  const live = await new Promise<boolean>((done) => {
    const probe = connect(path);
    probe.once('connect', () => {
      probe.destroy();
      done(true);
    });
    probe.once('error', () => done(false));
  });
  if (live) throw new WalletError('CONFIG', `a signer daemon already listens on ${path}`);
  try {
    const now = lstatSync(path);
    if (now.dev !== probed.dev || now.ino !== probed.ino) {
      throw new WalletError(
        'CONFIG',
        `${path} changed while the signer daemon probed it: it listens only where nothing else is`,
      );
    }
    unlinkSync(path);
  } catch (error) {
    if (error instanceof WalletError) throw error;
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw new WalletError('CONFIG', `${path}: ${(error as NodeJS.ErrnoException).code ?? 'error'}`);
  }
}

/**
 * Listens on `path`, made with no access for others from the start (the umask held for the bind,
 * where this process may set one), then set to 0660 by the caller.
 */
function listen(server: Server, path: string): Promise<void> {
  return new Promise((done, fail) => {
    server.once('error', fail);
    let previous: number | undefined;
    try {
      previous = process.umask(0o117);
    } catch {
      previous = undefined;
    }
    try {
      server.listen(path, () => {
        server.off('error', fail);
        done();
      });
    } finally {
      if (previous !== undefined) process.umask(previous);
    }
  });
}
