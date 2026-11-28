// agentpay's installer. An api that serves the one-file CLI (apps/api/src/install.ts) serves this
// file beside it at /install/install.mjs, and the one line an agent runs (installLine below)
// fetches it and calls main() with the origin it came from:
//
//   node -e "o='<origin>';fetch(o+'/install/install.mjs')…then(m=>m.main(o))…"
//
// The line stays short and fixed, so what the install does can change here, with tests, without
// the line changing where it has been pasted. It needs only node: no curl, no checksum tool, no
// shell beyond the one that runs `node -e`, no package manager, no sudo, and it edits no shell
// profile.
//
// What main() does:
//   1. fetches <origin>/install/agentpay.mjs and its .sha256 as bytes (or, given a pinned hash,
//      <origin>/install/<hash>/agentpay.mjs checked against that hash alone), and refuses any
//      mismatch, any answer but 200 and any network error;
//   2. picks the directory: the first PATH directory holding `node` (as the calling shell finds
//      it), when this user can write there and it is not a version manager's own (a `shims`
//      directory, as mise's, asdf's and nodenv's are, whose reshim removes files they did not
//      make; or the node install a shim ran, which mise, asdf and nodenv put first on the PATH
//      node sees but the calling shell never has, and which goes with that Node version), and
//      when the only `agentpay` there, if any, is an earlier install of its own (another company
//      publishes an npm package of that name, whose command lands beside node: it is never
//      replaced); otherwise ~/.local/bin, made if missing;
//   3. writes the file under a temporary name, checks the bytes on disk and that it answers
//      `--version`, then puts it in place as agentpay.mjs with a link `agentpay` to it beside it:
//      Node reads the link's target, whose `.mjs` ending makes it an ES module on every Node 22
//      (22.0 to 22.6 read a file with no ending as CommonJS). Beside node, only an earlier
//      install of its own is replaced; in ~/.local/bin, that or a plain file named `agentpay`,
//      while a link there to anything else (another program's) or a directory stops it;
//   4. runs the installed `agentpay --version`, and says what a shell will find by the name
//      `agentpay`: the first runnable file of that name along PATH is this install (by real
//      path), or another program shadows it (named, with the full path of this install), or none
//      is found (the full path; Make.fun's makefun looks in ~/.local/bin by itself). When another
//      `agentpay` beside node sent it to ~/.local/bin, the line before says so and names it;
//   5. exits 0 only when all of that held (what a shell finds by name does not change it). On
//      any failure it prints one line on standard error, exits 1, leaves no new file behind, and
//      leaves an earlier install as it was.
// Windows is not covered yet: it says so and how to run the file with node, and exits 1.
//
// It must run on Node 22.0: only APIs that Node 22.0 has.
import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';

export const FILE_NAME = 'agentpay.mjs';
export const LINK_NAME = 'agentpay';
export const INSTALLER_NAME = 'install.mjs';
/** The fallback when node's own directory will not do: made if missing, never added to a profile. */
export const FALLBACK_DIR = join('.local', 'bin');
/** The oldest Node the CLI runs on. */
export const NODE_MAJOR_FLOOR = 22;
const HEX_SHA256 = /^[0-9a-f]{64}$/;
const FETCH_TIMEOUT_MS = 120_000;
const VERSION_TIMEOUT_MS = 60_000;

/**
 * The one line an agent runs, for an api at `origin`: fetch this installer, import it and call
 * main() with that origin (and the pinned hash, when one is given). 316 characters for a
 * 19-character origin, so within Make.fun's 400 for an origin of up to 103; no backtick, no `$`
 * and no `!`, so dash, busybox ash, bash and zsh hand it to node unchanged. Its catch prints
 * why: Node's fetch rejects with a bare `fetch failed` and keeps the reason (a refused
 * connection, a name that does not resolve, a bad certificate) in its cause, so the catch prints
 * the cause's message, else the cause's code (a name whose every address refused gives an
 * AggregateError with no message, and its code), else the error itself.
 */
export function installLine(origin, pinnedSha256) {
  const pin = pinnedSha256 === undefined ? '' : `,'${pinnedSha256}'`;
  return `node -e "o='${origin}';fetch(o+'/install/${INSTALLER_NAME}').then(r=>r.ok?r.text():Promise.reject(r.url+' '+r.status)).then(t=>import('data:text/javascript,'+encodeURIComponent(t))).then(m=>m.main(o${pin})).catch(e=>{console.error('agentpay install failed: '+(e.cause?.message||e.cause?.code||e));process.exitCode=1})"`;
}

class InstallError extends Error {}

const sha256 = (bytes) => createHash('sha256').update(bytes).digest('hex');

function isExecutableFile(path) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isWritableDir(path) {
  try {
    if (!statSync(path).isDirectory()) return false;
    accessSync(path, constants.W_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function lexists(path) {
  try {
    lstatSync(path);
    return true;
  } catch {
    return false;
  }
}

/** PATH's directories, resolved, in order; empty entries (the working directory) are skipped. */
export function pathDirs(pathEnv) {
  return (pathEnv ?? '')
    .split(delimiter)
    .filter((dir) => dir !== '')
    .map((dir) => resolve(dir));
}

/**
 * A version manager's own directory, which no install should write into: a `shims` directory
 * (mise, asdf, nodenv), or one inside the Node installs a shim or a per-shell link points at
 * (mise's and asdf's `installs/`, nodenv's `versions/`, Volta's `tools/`, fnm's per-shell
 * `fnm_multishells/`). A shim runs node with that install's directory first on PATH, so node
 * sees it, while the calling shell does not.
 */
export function versionManagerDir(dir) {
  const parts = resolve(dir).split(sep);
  const pair = (first, second) =>
    parts.some((part, i) => part === first && parts[i + 1] === second);
  return (
    parts.at(-1) === 'shims' ||
    pair('mise', 'installs') ||
    pair('.asdf', 'installs') ||
    pair('asdf', 'installs') ||
    pair('.nodenv', 'versions') ||
    pair('.volta', 'tools') ||
    parts.includes('fnm_multishells')
  );
}

/**
 * The file a shell runs for the bare command `name`: the first runnable file of that name along
 * PATH, or undefined when there is none. It is looked up on the PATH this installer was given,
 * which is the calling shell's, with whatever a version manager's shim put in front of it.
 */
export function firstOnPath(name, pathEnv) {
  for (const dir of pathDirs(pathEnv)) {
    const path = join(dir, name);
    if (isExecutableFile(path)) return path;
  }
  return undefined;
}

/** The same file once every link is followed; a path that cannot be followed is its own. */
function realPath(path) {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

/**
 * Whether `<dir>/agentpay` is an earlier install of this installer: a link whose target names the
 * `agentpay.mjs` beside it, the only shape this installer (and the by-hand steps in the README)
 * leaves. Another program's command of that name is something else: npm links a package's bin
 * into `../lib/node_modules/<package>/…`, Homebrew into its Cellar, and a plain file or a
 * directory is never what this installer puts there. So the shape alone tells them apart, and no
 * mark of its own is needed.
 */
export function isOwnInstall(dir) {
  const link = join(dir, LINK_NAME);
  try {
    if (!lstatSync(link).isSymbolicLink()) return false;
    return resolve(dir, readlinkSync(link)) === resolve(dir, FILE_NAME);
  } catch {
    return false;
  }
}

/**
 * In the fallback directory, what makes `<dir>/agentpay` plainly another program's, said as the
 * start of a sentence, or undefined when it may be replaced. A link whose target is not the
 * `agentpay.mjs` beside it is one: an npm prefix of ~/.local links another package's command
 * there, into `../lib/node_modules/…`. So is a directory. A plain file is replaced: the README's
 * from-repo steps leave one there, which is this program's.
 */
function notOursInFallback(dir) {
  const path = join(dir, LINK_NAME);
  let stat;
  try {
    stat = lstatSync(path);
  } catch {
    return undefined;
  }
  if (stat.isDirectory()) return `${path} is a directory, not an earlier install of this installer`;
  if (stat.isSymbolicLink() && !isOwnInstall(dir)) {
    let target;
    try {
      target = readlinkSync(path);
    } catch {
      target = 'a target that cannot be read';
    }
    return `${path} is another program's agentpay, a link to ${target}`;
  }
  return undefined;
}

/**
 * Where to install: `{ dir, nodeDir, fallback, why, onPath, other }`. `nodeDir` is the first PATH
 * directory holding an executable `node`; it is the choice unless it is a shim directory, this
 * user cannot write there, or it already holds an `agentpay` that is not an earlier install of
 * this installer (`other`, its path: another program's, left as it is), and then `dir` is
 * `<home>/.local/bin` and `why` says which.
 */
export function chooseDir({ pathEnv, home }) {
  const dirs = pathDirs(pathEnv);
  const nodeDir = dirs.find((dir) => isExecutableFile(join(dir, 'node')));
  let why;
  let other;
  if (nodeDir === undefined) why = 'no node was found on PATH';
  else if (versionManagerDir(nodeDir)) why = `${nodeDir} is a version manager's own directory`;
  else if (!isWritableDir(nodeDir)) why = `${nodeDir}, where node is, is not writable by this user`;
  else if (lexists(join(nodeDir, LINK_NAME)) && !isOwnInstall(nodeDir)) {
    other = join(nodeDir, LINK_NAME);
    why = `${nodeDir}, where node is, already holds another agentpay, ${other}, which is not an earlier install of this installer and is left as it is`;
  } else return { dir: nodeDir, nodeDir, fallback: false, why: undefined, onPath: true, other };
  const dir = join(home, FALLBACK_DIR);
  return { dir, nodeDir, fallback: true, why, onPath: dirs.includes(resolve(dir)), other };
}

/**
 * Why a fetch failed. Node's fetch rejects with `fetch failed` and keeps the reason in `cause`;
 * when a name's every address refused, that cause is an AggregateError with no message of its
 * own, and the reasons are its `errors`.
 */
function whyFetchFailed(error) {
  const cause = error?.cause;
  const each = Array.isArray(cause?.errors)
    ? cause.errors
        .map((inner) => inner?.message)
        .filter(Boolean)
        .join('; ')
    : '';
  return cause?.message || each || cause?.code || error?.message || String(error);
}

async function fetchBytes(fetchImpl, url) {
  let answer;
  try {
    answer = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (error) {
    throw new InstallError(`${url} could not be fetched: ${whyFetchFailed(error)}`);
  }
  if (answer.status !== 200) throw new InstallError(`${url} answered ${answer.status}`);
  return Buffer.from(await answer.arrayBuffer());
}

/**
 * Runs `argv --version` with telemetry off (an install is not a use) and answers the version it
 * printed, or undefined with why.
 */
function versionOf(command, args, env) {
  const ran = spawnSync(command, [...args, '--version'], {
    env: { ...env, AGENTPAY_TELEMETRY: '0' },
    encoding: 'utf8',
    input: '',
    timeout: VERSION_TIMEOUT_MS,
  });
  if (ran.error !== undefined) return { why: ran.error.message };
  try {
    const answer = JSON.parse(ran.stdout.trim().split('\n')[0] ?? '');
    if (ran.status === 0 && answer.ok === true && typeof answer.version === 'string') {
      return { version: answer.version };
    }
  } catch {
    // Not the CLI's one JSON line.
  }
  const said = (ran.stderr || ran.stdout || '').trim().split('\n')[0] ?? '';
  return { why: `exit ${ran.status ?? ran.signal}${said === '' ? '' : `: ${said.slice(0, 200)}`}` };
}

/**
 * Installs the CLI from `origin`. Answers `{ code, lines, errors }` and changes nothing outside
 * the chosen directory. Every input is a parameter, so a test can hand it temp directories, a
 * loopback origin and a platform.
 */
export async function install({
  origin,
  pinnedSha256,
  env = process.env,
  home = homedir(),
  platform = process.platform,
  nodeVersion = process.version,
  execPath = process.execPath,
  fetchImpl = globalThis.fetch,
}) {
  const lines = [];
  const base = String(origin ?? '').replace(/\/+$/, '');
  if (platform === 'win32') {
    return {
      code: 1,
      lines,
      errors: [
        `agentpay install does not cover Windows yet: download ${base}/install/${FILE_NAME}, check it against ${base}/install/${FILE_NAME}.sha256, and run it as node ${FILE_NAME} <verb>`,
      ],
    };
  }
  let placed;
  let made;
  try {
    if (!/^https?:\/\/[^/]+$/.test(base)) {
      throw new InstallError(`${JSON.stringify(origin)} is not an http(s) origin`);
    }
    const major = Number(/^v(\d+)\./.exec(nodeVersion)?.[1]);
    if (!(major >= NODE_MAJOR_FLOOR)) {
      throw new InstallError(
        `agentpay needs Node ${NODE_MAJOR_FLOOR} or later; this is ${nodeVersion}`,
      );
    }

    // 1. The file and the hash it must have, both in memory before anything is written.
    let expected;
    let fileUrl;
    if (pinnedSha256 === undefined) {
      fileUrl = `${base}/install/${FILE_NAME}`;
      const line = (await fetchBytes(fetchImpl, `${fileUrl}.sha256`)).toString('utf8');
      expected = line.trim().split(/\s+/)[0]?.toLowerCase() ?? '';
      if (!HEX_SHA256.test(expected)) throw new InstallError(`${fileUrl}.sha256 names no sha256`);
    } else {
      expected = String(pinnedSha256).toLowerCase();
      if (!HEX_SHA256.test(expected)) {
        throw new InstallError(`the pinned hash ${JSON.stringify(pinnedSha256)} is not a sha256`);
      }
      fileUrl = `${base}/install/${expected}/${FILE_NAME}`;
    }
    const bytes = await fetchBytes(fetchImpl, fileUrl);
    const got = sha256(bytes);
    if (got !== expected) {
      throw new InstallError(`${fileUrl} hashes to ${got}, not the ${expected} it must have`);
    }

    // 2. Where.
    const where = chooseDir({ pathEnv: env.PATH, home });
    if (where.other !== undefined && resolve(where.dir) === where.nodeDir) {
      // node runs from the fallback directory itself: there is no other place, and another
      // program's command is never replaced.
      throw new InstallError(
        `${where.other} is another program's agentpay beside node, and ${where.dir} is the only place this installer could use; it is left as it is: rename or remove it, then run this again`,
      );
    }
    const otherInFallback = where.fallback ? notOursInFallback(where.dir) : undefined;
    if (otherInFallback !== undefined) {
      throw new InstallError(
        `${otherInFallback}, and ${where.dir} is the only place this installer could use; it is left as it is: rename or remove it, then run this again`,
      );
    }
    if (where.fallback) made = { top: mkdirSync(where.dir, { recursive: true }), dir: where.dir };
    if (!isWritableDir(where.dir))
      throw new InstallError(`${where.dir} is not writable by this user`);
    const file = join(where.dir, FILE_NAME);
    const link = join(where.dir, LINK_NAME);
    for (const path of [file, link]) {
      if (lexists(path) && lstatSync(path).isDirectory()) {
        throw new InstallError(`${path} is a directory`);
      }
    }

    // 3. Under a temporary name first: the bytes on disk, and an answer to --version.
    const tag = `${process.pid}-${randomBytes(4).toString('hex')}`;
    const tmp = join(where.dir, `.agentpay-${tag}.mjs`);
    placed = { tmp, file, link, tag, oldFile: undefined, oldLink: undefined, moved: false };
    writeFileSync(tmp, bytes, { mode: 0o755, flag: 'wx' });
    if (sha256(readFileSync(tmp)) !== expected) {
      throw new InstallError(`${tmp} does not hold the bytes written to it`);
    }
    const before = versionOf(execPath, [tmp], env);
    if (before.version === undefined) {
      throw new InstallError(`the downloaded file does not answer --version (${before.why})`);
    }

    // Then in place, keeping what was there until the installed link has answered.
    if (lexists(file)) {
      placed.oldFile = join(where.dir, `.agentpay-${tag}.old.mjs`);
      renameSync(file, placed.oldFile);
    }
    if (lexists(link)) {
      placed.oldLink = join(where.dir, `.agentpay-${tag}.old`);
      renameSync(link, placed.oldLink);
    }
    placed.moved = true;
    renameSync(tmp, file);
    symlinkSync(FILE_NAME, link);

    // 4. The installed program, as an agent's shell runs it (its shebang finds node on PATH);
    // if this PATH has no node, as the node running this installer runs it.
    let runBy = link;
    let after = versionOf(link, [], env);
    if (after.version === undefined) {
      const direct = versionOf(execPath, [link], env);
      if (direct.version === undefined) {
        throw new InstallError(`the installed ${link} does not answer --version (${after.why})`);
      }
      runBy = `${execPath} ${link}`;
      after = direct;
    }
    for (const old of [placed.oldFile, placed.oldLink]) {
      if (old !== undefined) rmSync(old, { force: true });
    }
    placed = undefined;

    lines.push(
      `agentpay ${after.version} installed: ${link}, a link to ${FILE_NAME} beside it (sha256 ${expected})`,
    );
    if (where.fallback) lines.push(`not beside node: ${where.why}`);
    lines.push(foundByName({ runBy, link, where, pathEnv: env.PATH, home }));
    return { code: 0, lines, errors: [] };
  } catch (error) {
    let kept = '';
    if (placed !== undefined) kept = undo(placed);
    if (made?.top !== undefined) removeMade(made);
    const why = error instanceof InstallError ? error.message : (error?.message ?? String(error));
    return {
      code: 1,
      lines,
      errors: [`agentpay install failed: ${why}. Nothing was installed${kept}.`],
    };
  }
}

/**
 * The line that says how to run what was installed: by name when a shell's first `agentpay` on
 * PATH is this install (the same file once links are followed); else the full path, naming the
 * other program a shell would run instead, or saying that none is on PATH.
 */
function foundByName({ runBy, link, where, pathEnv, home }) {
  if (runBy !== link) return `no node on this PATH runs it by name: run it as ${runBy}`;
  const found = firstOnPath(LINK_NAME, pathEnv);
  if (found !== undefined && realPath(found) === realPath(link)) {
    return 'a shell finds this install by name: run agentpay';
  }
  if (found !== undefined) {
    return `a shell finds another agentpay first on PATH, ${found}, not this install: run this one as ${link}, or remove that one or put ${where.dir} before ${dirname(found)} on PATH; Make.fun's makefun finds that one first too`;
  }
  const notOn = where.onPath ? '' : ` (${where.dir} is not on it)`;
  const makefun =
    resolve(where.dir) === resolve(home, FALLBACK_DIR)
      ? "; Make.fun's makefun finds it there by itself"
      : '';
  return `no agentpay is on PATH${notOn}: run it as ${link}${makefun}`;
}

/** Takes back a partial install: the new files go, what was there before comes back. */
function undo(placed) {
  rmSync(placed.tmp, { force: true });
  if (!placed.moved) return '';
  rmSync(placed.link, { force: true });
  rmSync(placed.file, { force: true });
  if (placed.oldFile !== undefined) renameSync(placed.oldFile, placed.file);
  if (placed.oldLink !== undefined) renameSync(placed.oldLink, placed.link);
  return placed.oldFile !== undefined || placed.oldLink !== undefined
    ? `; the earlier ${placed.link} is as it was`
    : '';
}

/** Removes the directories this run made for the fallback, deepest first, while they are empty. */
function removeMade({ top, dir }) {
  for (let at = dir; at.length >= top.length; at = dirname(at)) {
    try {
      rmdirSync(at);
    } catch {
      return;
    }
    if (at === top) return;
  }
}

/** What the line calls: installs, prints, and sets the exit code. */
export async function main(origin, pinnedSha256) {
  const result = await install({ origin, pinnedSha256 });
  for (const line of result.lines) process.stdout.write(`${line}\n`);
  for (const line of result.errors) process.stderr.write(`${line}\n`);
  process.exitCode = result.code;
  return result.code;
}

// Run as a file: `node install.mjs <origin> [<pinned sha256>]`.
if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main(process.argv[2], process.argv[3]);
}
