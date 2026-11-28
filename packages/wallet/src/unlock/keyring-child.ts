import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { isAbsolute, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The OS store behind a child process. `@napi-rs/keyring` 2.1.2 builds its
 * Secret Service connection inside `new AsyncEntry()`, on the JS thread, and a session bus that
 * accepts and never answers blocks it for good (keyring-node issue 156): no timer fires, a worker's
 * `terminate()` and `process.exit()` hang too. So every call into the module runs in a short-lived
 * `node` child that is killed (SIGKILL) at the deadline, and the wallet goes on without it.
 *
 * The child keeps that deadline itself as well: a parent that a signal ends, or that is killed,
 * never fires its timer, and a child blocked in the store's call would then stay for good. So the
 * child's first act is a watchdog worker thread, whose event loop no block of the child's own
 * thread can stop: at the deadline it writes the `timeout` answer and kills its process
 * (SIGKILL), whether the parent is there to read it or not. The store's call stays on the child's
 * own thread, where the module is loaded as it always was.
 *
 * The child's code is `KEYRING_CHILD_SOURCE`, run with `--eval`, so it needs no file of its own
 * beside a bundle. Its one argument is the deadline (milliseconds since the epoch), the parent's
 * own; its request (the module to import, the service, the account and the operation) goes in on
 * stdin; the answer, the secret included, comes back as one JSON line on stdout. No secret is ever
 * in its argv or its environment: `ensure` makes the fresh secret in the child.
 */

/** `get` reads the entry; `ensure` reads it and, when it holds none, sets a fresh one and reads it back. */
export type KeyringOp = 'get' | 'ensure';

export interface KeyringChildRequest {
  /** A `file:` URL (or a path) of the module to import: `@napi-rs/keyring`, or a test's stand-in. */
  module: string;
  service: string;
  account: string;
  op: KeyringOp;
  /** How many random bytes `ensure` makes, as base64. */
  bytes: number;
}

/**
 * What a call answered. `load`: the module could not be imported; `store`: the store refused;
 * `timeout`: no answer by the deadline (the child was killed, by the parent or by its own
 * watchdog); `child`: node could not start, or the child ended with no answer.
 */
export type KeyringChildAnswer =
  | { ok: true; value: string | null }
  | { ok: false; stage: 'load' | 'store' | 'timeout' | 'child'; code?: string; why: string };

/** The most a child may print before its answer is dropped as not one. */
const ANSWER_MAX_BYTES = 65_536;

/**
 * The watchdog's code, an ES module the worker loads from a `data:` URL: at `workerData.ms` it
 * writes `workerData.line` to the process's stdout (gone with the parent at worst) and kills the
 * process.
 */
const WATCHDOG_SOURCE: string = [
  "import { workerData } from 'node:worker_threads';",
  "import { writeSync } from 'node:fs';",
  'setTimeout(() => {',
  '  try {',
  '    writeSync(1, workerData.line);',
  '  } catch {',
  '    // No one to read it.',
  '  }',
  "  process.kill(process.pid, 'SIGKILL');",
  '}, workerData.ms);',
].join('\n');

/**
 * The child's code, an ES module. Plain strings only (no template literals), so it reads the same
 * here and in the bundle.
 */
export const KEYRING_CHILD_SOURCE: string = [
  "import { randomBytes } from 'node:crypto';",
  "import { Worker } from 'node:worker_threads';",
  // The deadline is kept on a thread of its own before anything else is done: see the note above.
  'const [timeoutMs, deadline] = process.argv.slice(-2).map(Number);',
  'const ms = Math.max(0, Math.min(2147483647, deadline - Date.now()));',
  "const why = 'no answer within ' + timeoutMs + ' ms';",
  "const late = JSON.stringify({ ok: false, stage: 'timeout', why }) + '\\n';",
  `const watchdog = ${JSON.stringify(`data:text/javascript,${encodeURIComponent(WATCHDOG_SOURCE)}`)};`,
  'new Worker(new URL(watchdog), { workerData: { ms, line: late } }).unref();',
  'const send = (answer) =>',
  "  new Promise((done) => process.stdout.write(JSON.stringify(answer) + '\\n', () => done()));",
  'const text = (error) => String((error && error.message) || error);',
  'let request;',
  'try {',
  '  const chunks = [];',
  '  for await (const chunk of process.stdin) chunks.push(chunk);',
  "  request = JSON.parse(Buffer.concat(chunks).toString('utf8'));",
  '} catch (error) {',
  "  await send({ ok: false, stage: 'child', why: 'it could not read its request: ' + text(error) });",
  '  process.exit(0);',
  '}',
  'let AsyncEntry;',
  'try {',
  '  const loaded = await import(request.module);',
  '  AsyncEntry = loaded.AsyncEntry || (loaded.default && loaded.default.AsyncEntry);',
  "  if (typeof AsyncEntry !== 'function') throw new Error('the module has no AsyncEntry');",
  '} catch (error) {',
  "  await send({ ok: false, stage: 'load', why: text(error) });",
  '  process.exit(0);',
  '}',
  'try {',
  '  const entry = new AsyncEntry(request.service, request.account);',
  '  let value = await entry.getPassword();',
  "  if ((value === null || value === undefined) && request.op === 'ensure') {",
  "    const fresh = randomBytes(request.bytes).toString('base64');",
  '    await entry.setPassword(fresh);',
  '    value = await entry.getPassword();',
  '    if (value !== fresh) {',
  "      await send({ ok: false, stage: 'store', why: 'the secret it was given did not read back' });",
  '      process.exit(0);',
  '    }',
  '  }',
  '  await send({ ok: true, value: value === undefined ? null : value });',
  '} catch (error) {',
  "  const code = error && typeof error.code === 'string' ? error.code : undefined;",
  "  await send({ ok: false, stage: 'store', code, why: text(error) });",
  '}',
  'process.exit(0);',
].join('\n');

/** A module path or URL as the `file:` URL the child imports. */
export function moduleUrl(specifier: string): string {
  if (/^[a-z][a-z0-9+.-]*:/i.test(specifier) && !isAbsolute(specifier)) return specifier;
  return pathToFileURL(resolve(specifier)).href;
}

/**
 * `@napi-rs/keyring`'s entry, resolved from this module (an optional dependency); throws when it is
 * not installed.
 */
export function napiKeyringUrl(): string {
  return pathToFileURL(createRequire(import.meta.url).resolve('@napi-rs/keyring')).href;
}

function isAnswer(value: unknown): value is KeyringChildAnswer {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  if (v.ok === true) return v.value === null || typeof v.value === 'string';
  return (
    v.ok === false &&
    (v.stage === 'load' || v.stage === 'store' || v.stage === 'timeout' || v.stage === 'child') &&
    typeof v.why === 'string' &&
    (v.code === undefined || typeof v.code === 'string')
  );
}

/**
 * Runs one call in a fresh `node` child and answers what it said, or `timeout` once `timeoutMs`
 * has passed (the child is killed then, whatever it is doing, and kills itself then if this
 * process is gone). Never throws.
 */
export function runKeyringChild(
  request: KeyringChildRequest,
  timeoutMs: number,
): Promise<KeyringChildAnswer> {
  return new Promise((done) => {
    let answered = false;
    let timer: NodeJS.Timeout | undefined;
    const finish = (answer: KeyringChildAnswer): void => {
      if (answered) return;
      answered = true;
      clearTimeout(timer);
      done(answer);
    };
    // The child gets this process's environment (the store needs its DBUS_SESSION_BUS_ADDRESS or
    // its keychain), less NODE_OPTIONS, so a preload or an inspector does not ride along.
    const env = { ...process.env };
    delete env.NODE_OPTIONS;
    const deadline = Date.now() + timeoutMs;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(
        process.execPath,
        [
          '--input-type=module',
          '--eval',
          KEYRING_CHILD_SOURCE,
          String(timeoutMs),
          String(deadline),
        ],
        { stdio: ['pipe', 'pipe', 'ignore'], env, windowsHide: true },
      );
    } catch (error) {
      finish({ ok: false, stage: 'child', why: `node could not be started (${String(error)})` });
      return;
    }
    timer = setTimeout(() => {
      child.kill('SIGKILL');
      finish({ ok: false, stage: 'timeout', why: `no answer within ${timeoutMs} ms` });
    }, timeoutMs);
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout?.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size <= ANSWER_MAX_BYTES) chunks.push(chunk);
      else chunk.fill(0);
    });
    child.on('error', (error: NodeJS.ErrnoException) => {
      finish({
        ok: false,
        stage: 'child',
        why: `node could not be started (${error.code ?? error.message})`,
      });
    });
    child.on('close', (code, signal) => {
      const raw = Buffer.concat(chunks);
      for (const chunk of chunks) chunk.fill(0);
      const lines = raw.toString('utf8').trim().split('\n');
      raw.fill(0);
      let parsed: unknown;
      try {
        parsed = size <= ANSWER_MAX_BYTES ? JSON.parse(lines[lines.length - 1] ?? '') : undefined;
      } catch {
        parsed = undefined;
      }
      if (isAnswer(parsed)) {
        finish(parsed);
        return;
      }
      finish({
        ok: false,
        stage: 'child',
        why: `the keychain helper ended (${signal ?? `exit ${code}`}) without an answer`,
      });
    });
    child.stdin?.on('error', () => {});
    child.stdin?.end(JSON.stringify(request));
  });
}
