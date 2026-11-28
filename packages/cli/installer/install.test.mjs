// The installer against a loopback api of its own, in temp directories: where it installs, the
// link, the fallback, the shim directory, what a shell finds by name, and every failure leaving
// nothing new and an earlier install as it was. The CLI it installs here is a stand-in that
// answers `--version` the way the real one does; the real file's run is the install-path proof's.
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { chooseDir, FILE_NAME, install, installLine, LINK_NAME } from './install.mjs';

const INSTALLER = readFileSync(new URL('./install.mjs', import.meta.url));
const ROOT_USER = process.getuid?.() === 0;

/** A stand-in CLI: ES module syntax, one JSON line for --version, as agentpay.mjs answers. */
const cli = (version, exit = 0) =>
  Buffer.from(
    `#!/usr/bin/env node\nimport process from 'node:process';\nprocess.stdout.write(JSON.stringify({ ok: ${exit === 0}, version: '${version}' }) + '\\n');\nprocess.exit(${exit});\n`,
  );
const hex = (bytes) => createHash('sha256').update(bytes).digest('hex');

let server;
let origin;
/** What the api answers: path to [status, body]. */
let routes = new Map();

function serve(bytes, { checksum = `${hex(bytes)}  agentpay.mjs\n` } = {}) {
  routes = new Map([
    ['/install/agentpay.mjs', [200, bytes]],
    [`/install/${hex(bytes)}/agentpay.mjs`, [200, bytes]],
    ['/install/agentpay.mjs.sha256', [200, Buffer.from(checksum)]],
    ['/install/install.mjs', [200, INSTALLER]],
  ]);
}

beforeAll(async () => {
  server = createServer((req, res) => {
    const [status, body] = routes.get(req.url) ?? [404, Buffer.from('{"code":"NOT_FOUND"}')];
    res.writeHead(status, { 'content-length': body.length }).end(body);
  });
  await new Promise((ok) => server.listen(0, '127.0.0.1', ok));
  origin = `http://127.0.0.1:${server.address().port}`;
});

afterAll(() => new Promise((ok) => server.close(ok)));

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) {
    chmodTree(dir);
    rmSync(dir, { recursive: true, force: true });
  }
});

function chmodTree(dir) {
  try {
    chmodSync(dir, 0o755);
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) chmodTree(join(dir, entry.name));
    }
  } catch {
    // Gone already.
  }
}

/** A machine of its own: a home, and a directory holding `node` (a link to this test's node). */
function machine({ nodeDirName = 'bin', nodeDirIn = 'node' } = {}) {
  const root = mkdtempSync(join(tmpdir(), 'agentpay-installer-'));
  dirs.push(root);
  const home = join(root, 'home');
  const nodeDir = join(root, nodeDirIn, nodeDirName);
  mkdirSync(home, { recursive: true });
  mkdirSync(nodeDir, { recursive: true });
  symlinkSync(process.execPath, join(nodeDir, 'node'));
  const env = { PATH: `${nodeDir}:/usr/bin:/bin`, HOME: home };
  return { root, home, nodeDir, env };
}

const run = (m, extra = {}) =>
  install({ origin, env: m.env, home: m.home, fetchImpl: fetch, ...extra });

/** `agentpay --version` as a shell of this machine runs it, by name or by path. */
function answer(m, command = LINK_NAME) {
  const ran = spawnSync('/bin/sh', ['-c', `${command} --version`], {
    env: m.env,
    encoding: 'utf8',
  });
  return ran.status === 0 ? JSON.parse(ran.stdout).version : `exit ${ran.status}: ${ran.stderr}`;
}

/**
 * The line through /bin/sh, as a child that this process must answer while it runs: spawnSync
 * would block the loopback api it fetches from.
 */
function shell(line, env) {
  return new Promise((ok, fail) => {
    const child = spawn('/bin/sh', ['-c', line], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => {
      stdout += d;
    });
    child.stderr.on('data', (d) => {
      stderr += d;
    });
    child.on('error', fail);
    child.on('close', (status) => ok({ status, stdout, stderr }));
  });
}

const listing = (dir) => (existsSync(dir) ? readdirSync(dir).sort() : null);

/** An origin nothing listens on: a loopback port that was just let go. */
async function refusingOrigin() {
  const closed = createServer();
  await new Promise((ok) => closed.listen(0, '127.0.0.1', ok));
  const { port } = closed.address();
  await new Promise((ok) => closed.close(ok));
  return `http://127.0.0.1:${port}`;
}

describe('installLine', () => {
  it('is one line with no backtick, $ or !: 316 characters for a 19-character origin, 400 for one of 103', () => {
    const origin19 = 'https://example.org';
    expect(origin19).toHaveLength(19);
    const line = installLine(origin19);
    expect(line).toHaveLength(316);
    expect(installLine(`https://${'a'.repeat(95)}`)).toHaveLength(400);
    expect(line).not.toMatch(/[`$!\n]/);
    expect(line.startsWith('node -e "')).toBe(true);
    expect(line).toContain(
      `console.error('agentpay install failed: '+(e.cause?.message||e.cause?.code||e))`,
    );
    expect(installLine(origin19, 'a'.repeat(64))).toContain(`m.main(o,'${'a'.repeat(64)}')`);
  });

  it('is the line packages/cli/README.md gives, plain and pinned', () => {
    const readme = readFileSync(new URL('../README.md', import.meta.url), 'utf8');
    expect(readme).toContain(installLine('https://api.example.com'));
    expect(readme).toContain(
      installLine('https://api.example.com', '<sha256 of the file you built>'),
    );
  });

  it('installs through a POSIX sh, fetching and importing the served installer', async () => {
    const m = machine();
    serve(cli('1.2.3'));
    const ran = await shell(installLine(origin), m.env);
    expect(ran.status, ran.stderr).toBe(0);
    expect(ran.stdout).toContain(`agentpay 1.2.3 installed: ${join(m.nodeDir, LINK_NAME)}`);
    expect(answer(m)).toBe('1.2.3');
  });

  it('exits 1 with one line when the installer is not served', async () => {
    const m = machine();
    routes = new Map();
    const ran = await shell(installLine(origin), m.env);
    expect(ran.status).toBe(1);
    expect(ran.stderr.trim()).toBe(`agentpay install failed: ${origin}/install/install.mjs 404`);
    expect(listing(m.nodeDir)).toEqual(['node']);
  });

  it('names why a fetch failed, not only that it did, when the origin refuses the connection', async () => {
    const m = machine();
    const ran = await shell(installLine(await refusingOrigin()), m.env);
    expect(ran.status).toBe(1);
    const said = ran.stderr.trim();
    expect(said.split('\n')).toHaveLength(1);
    expect(said).toMatch(/^agentpay install failed: .*ECONNREFUSED/);
    expect(said).not.toBe('agentpay install failed: TypeError: fetch failed');
    expect(listing(m.nodeDir)).toEqual(['node']);
  });

  it('names the code when every address of a name refused, whose cause has no message', async () => {
    // A name with an IPv6 and an IPv4 address that both refuse: Node's fetch rejects with
    // `fetch failed`, its cause an AggregateError whose own message is empty. The line's node is
    // handed a fetch that rejects that way.
    const m = machine();
    const stub = join(m.root, 'refuse-every-address.mjs');
    writeFileSync(
      stub,
      "const cause = Object.assign(new AggregateError([new Error('connect ECONNREFUSED ::1:1'), new Error('connect ECONNREFUSED 127.0.0.1:1')], ''), { code: 'ECONNREFUSED' });\nglobalThis.fetch = () => Promise.reject(new TypeError('fetch failed', { cause }));\n",
    );
    const ran = await shell(installLine(origin), { ...m.env, NODE_OPTIONS: `--import=${stub}` });
    expect(ran.status).toBe(1);
    expect(ran.stderr.trim()).toBe('agentpay install failed: ECONNREFUSED');
    expect(listing(m.nodeDir)).toEqual(['node']);
  });
});

describe('chooseDir', () => {
  it('takes the first PATH directory holding node when it is writable and no shim directory', () => {
    const m = machine();
    const other = join(m.root, 'other');
    mkdirSync(other);
    expect(chooseDir({ pathEnv: `${other}:${m.nodeDir}:/usr/bin`, home: m.home })).toMatchObject({
      dir: m.nodeDir,
      fallback: false,
      onPath: true,
    });
  });

  it('falls back to ~/.local/bin from a shim directory, saying so', () => {
    const m = machine({ nodeDirName: 'shims' });
    const where = chooseDir({ pathEnv: m.env.PATH, home: m.home });
    expect(where).toMatchObject({ dir: join(m.home, '.local/bin'), fallback: true, onPath: false });
    expect(where.why).toBe(`${m.nodeDir} is a version manager's own directory`);
  });

  it("falls back from the node install a version manager's shim ran, which the shell never sees", () => {
    // mise runs node with its install first on PATH; the shell that ran the line had the shims.
    for (const [nodeDirIn, nodeDirName] of [
      ['.local/share/mise/installs/node/22', 'bin'],
      ['.asdf/installs/nodejs/22.23.5', 'bin'],
      ['.volta/tools/image/node/22.23.5', 'bin'],
      ['.local/state/fnm_multishells/123_456', 'bin'],
      ['.nodenv/versions/22.23.5', 'bin'],
    ]) {
      const m = machine({ nodeDirIn, nodeDirName });
      const shims = join(m.root, 'shims');
      mkdirSync(shims);
      symlinkSync(process.execPath, join(shims, 'node'));
      const where = chooseDir({ pathEnv: `${m.nodeDir}:${shims}:/usr/bin`, home: m.home });
      expect(where, nodeDirIn).toMatchObject({ dir: join(m.home, '.local/bin'), fallback: true });
      expect(where.why).toBe(`${m.nodeDir} is a version manager's own directory`);
    }
    // nvm puts a version's own directory on the shell's PATH, with no shim: it is not one of these.
    const nvm = machine({
      nodeDirIn: join('.nvm', 'versions', 'node', 'v22.23.5'),
      nodeDirName: 'bin',
    });
    expect(chooseDir({ pathEnv: nvm.env.PATH, home: nvm.home })).toMatchObject({
      dir: nvm.nodeDir,
    });
  });

  it.skipIf(ROOT_USER)('falls back when node is in a directory this user cannot write', () => {
    const m = machine();
    chmodSync(m.nodeDir, 0o555);
    const local = join(m.home, '.local/bin');
    const where = chooseDir({ pathEnv: `${m.nodeDir}:${local}`, home: m.home });
    expect(where).toMatchObject({ dir: local, fallback: true, onPath: true });
    expect(where.why).toContain('is not writable by this user');
  });

  it('falls back when no node is on PATH', () => {
    const m = machine();
    expect(chooseDir({ pathEnv: '/nonexistent', home: m.home })).toMatchObject({
      dir: join(m.home, '.local/bin'),
      fallback: true,
      why: 'no node was found on PATH',
    });
  });
});

describe('install', () => {
  it('puts agentpay.mjs and a link agentpay to it beside node, and says it is on PATH', async () => {
    const m = machine();
    const bytes = cli('1.0.0');
    serve(bytes);
    const result = await run(m);
    expect(result.errors).toEqual([]);
    expect(result.code).toBe(0);
    expect(result.lines).toEqual([
      `agentpay 1.0.0 installed: ${join(m.nodeDir, LINK_NAME)}, a link to agentpay.mjs beside it (sha256 ${hex(bytes)})`,
      'a shell finds this install by name: run agentpay',
    ]);
    expect(listing(m.nodeDir)).toEqual([LINK_NAME, FILE_NAME, 'node']);
    expect(readFileSync(join(m.nodeDir, FILE_NAME))).toEqual(bytes);
    expect(statSync(join(m.nodeDir, FILE_NAME)).mode & 0o777).toBe(0o755);
    expect(lstatSync(join(m.nodeDir, LINK_NAME)).isSymbolicLink()).toBe(true);
    expect(readlinkSync(join(m.nodeDir, LINK_NAME))).toBe(FILE_NAME);
    expect(answer(m)).toBe('1.0.0');
    expect(existsSync(join(m.home, '.local'))).toBe(false);
  });

  it.skipIf(ROOT_USER)(
    "falls back to ~/.local/bin, made, when node's directory is not writable, and names the path to run",
    async () => {
      const m = machine();
      chmodSync(m.nodeDir, 0o555);
      serve(cli('1.0.0'));
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      const link = join(m.home, '.local/bin', LINK_NAME);
      expect(result.lines.slice(1)).toEqual([
        `not beside node: ${m.nodeDir}, where node is, is not writable by this user`,
        `no agentpay is on PATH (${join(m.home, '.local/bin')} is not on it): run it as ${link}; Make.fun's makefun finds it there by itself`,
      ]);
      expect(listing(m.nodeDir)).toEqual(['node']);
      expect(answer(m, link)).toBe('1.0.0');
    },
  );

  it('never writes into a shim directory', async () => {
    const m = machine({ nodeDirName: 'shims' });
    serve(cli('1.0.0'));
    const result = await run(m);
    expect(result.code, result.errors.join('\n')).toBe(0);
    expect(listing(m.nodeDir)).toEqual(['node']);
    expect(answer(m, join(m.home, '.local/bin', LINK_NAME))).toBe('1.0.0');
  });

  describe('says what a shell will find by the name agentpay', () => {
    it('another agentpay earlier on PATH: names it, says it is not this install, and gives the full path', async () => {
      const m = machine();
      const early = join(m.root, 'early');
      mkdirSync(early);
      const shadow = join(early, LINK_NAME);
      writeFileSync(shadow, cli('0.0.9'), { mode: 0o755 });
      m.env.PATH = `${early}:${m.env.PATH}`;
      serve(cli('1.0.0'));
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      const link = join(m.nodeDir, LINK_NAME);
      expect(result.lines.slice(1)).toEqual([
        `a shell finds another agentpay first on PATH, ${shadow}, not this install: run this one as ${link}, or remove that one or put ${m.nodeDir} before ${early} on PATH; Make.fun's makefun finds that one first too`,
      ]);
      expect(answer(m)).toBe('0.0.9');
      expect(answer(m, link)).toBe('1.0.0');
      expect(readFileSync(shadow)).toEqual(cli('0.0.9'));
    });

    it('an earlier agentpay on PATH that is a link to this install is this install', async () => {
      const m = machine();
      const early = join(m.root, 'early');
      mkdirSync(early);
      symlinkSync(join(m.nodeDir, FILE_NAME), join(early, LINK_NAME));
      m.env.PATH = `${early}:${m.env.PATH}`;
      serve(cli('1.0.0'));
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      expect(result.lines.slice(1)).toEqual(['a shell finds this install by name: run agentpay']);
      expect(answer(m)).toBe('1.0.0');
    });

    it('a nodenv-shaped PATH, its shims holding the only node: ~/.local/bin, and the full path to run', async () => {
      const m = machine({ nodeDirIn: join('home', '.nodenv'), nodeDirName: 'shims' });
      expect(m.env.PATH.startsWith(`${join(m.home, '.nodenv', 'shims')}:`)).toBe(true);
      serve(cli('1.0.0'));
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      const local = join(m.home, '.local/bin');
      const link = join(local, LINK_NAME);
      expect(result.lines.slice(1)).toEqual([
        `not beside node: ${m.nodeDir} is a version manager's own directory`,
        `no agentpay is on PATH (${local} is not on it): run it as ${link}; Make.fun's makefun finds it there by itself`,
      ]);
      expect(listing(m.nodeDir)).toEqual(['node']);
      expect(answer(m, link)).toBe('1.0.0');
    });

    it("the PATH a nodenv shim gives node, its version's bin first: never written into", async () => {
      // `nodenv exec` puts the version's own bin before the shims on the PATH node sees; the
      // shell that ran the line has only the shims.
      const m = machine({ nodeDirIn: join('home', '.nodenv'), nodeDirName: 'shims' });
      const version = join(m.home, '.nodenv', 'versions', '22.23.5', 'bin');
      mkdirSync(version, { recursive: true });
      symlinkSync(process.execPath, join(version, 'node'));
      m.env.PATH = `${version}:${m.env.PATH}`;
      serve(cli('1.0.0'));
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      const local = join(m.home, '.local/bin');
      expect(result.lines.slice(1)).toEqual([
        `not beside node: ${version} is a version manager's own directory`,
        `no agentpay is on PATH (${local} is not on it): run it as ${join(local, LINK_NAME)}; Make.fun's makefun finds it there by itself`,
      ]);
      expect(listing(version)).toEqual(['node']);
    });
  });

  it('in ~/.local/bin, replaces a plain file named agentpay and an older agentpay.mjs', async () => {
    const m = machine({ nodeDirName: 'shims' });
    const local = join(m.home, '.local/bin');
    mkdirSync(local, { recursive: true });
    writeFileSync(join(local, LINK_NAME), cli('0.0.1'), { mode: 0o755 });
    writeFileSync(join(local, FILE_NAME), cli('0.0.1'), { mode: 0o755 });
    serve(cli('2.0.0'));
    expect((await run(m)).code).toBe(0);
    expect(lstatSync(join(local, LINK_NAME)).isSymbolicLink()).toBe(true);
    expect(listing(local)).toEqual([LINK_NAME, FILE_NAME]);
    expect(answer(m, join(local, LINK_NAME))).toBe('2.0.0');
  });

  describe("beside node, replaces only an earlier install of its own: another program's agentpay is left as it is", () => {
    /** Each entry beside node, as it is on disk: the kind, a link's target, a file's bytes and mode. */
    function snapshot(dir) {
      const seen = {};
      for (const name of readdirSync(dir).sort()) {
        const path = join(dir, name);
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) seen[name] = { link: readlinkSync(path) };
        else if (stat.isDirectory()) seen[name] = { dir: snapshot(path), mode: stat.mode };
        else seen[name] = { bytes: readFileSync(path).toString('hex'), mode: stat.mode };
      }
      return seen;
    }

    /** The lines after the first when another agentpay beside node sent the install elsewhere. */
    const notBeside = (m, other) =>
      `not beside node: ${m.nodeDir}, where node is, already holds another agentpay, ${other}, which is not an earlier install of this installer and is left as it is`;
    const shadowed = (m, other) => {
      const local = join(m.home, '.local/bin');
      return `a shell finds another agentpay first on PATH, ${other}, not this install: run this one as ${join(local, LINK_NAME)}, or remove that one or put ${local} before ${m.nodeDir} on PATH; Make.fun's makefun finds that one first too`;
    };

    it('a regular file named agentpay: left byte for byte, the install in ~/.local/bin, both named', async () => {
      const m = machine();
      const other = join(m.nodeDir, LINK_NAME);
      writeFileSync(other, cli('0.0.9'), { mode: 0o755 });
      const before = snapshot(m.nodeDir);
      expect(chooseDir({ pathEnv: m.env.PATH, home: m.home })).toMatchObject({
        dir: join(m.home, '.local/bin'),
        fallback: true,
        other,
      });
      const bytes = cli('1.0.0');
      serve(bytes);
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      const link = join(m.home, '.local/bin', LINK_NAME);
      expect(result.lines).toEqual([
        `agentpay 1.0.0 installed: ${link}, a link to agentpay.mjs beside it (sha256 ${hex(bytes)})`,
        notBeside(m, other),
        shadowed(m, other),
      ]);
      expect(snapshot(m.nodeDir)).toEqual(before);
      expect(answer(m)).toBe('0.0.9');
      expect(answer(m, link)).toBe('1.0.0');
    });

    it("a link to an npm package's bin: left as it is, the install in ~/.local/bin, both named", async () => {
      const m = machine();
      const pkg = join(m.root, 'node', 'lib', 'node_modules', 'agentpay');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'bin.js'), cli('0.0.9'), { mode: 0o755 });
      const other = join(m.nodeDir, LINK_NAME);
      symlinkSync('../lib/node_modules/agentpay/bin.js', other);
      const before = snapshot(m.nodeDir);
      const pkgBefore = snapshot(pkg);
      serve(cli('1.0.0'));
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      expect(result.lines.slice(1)).toEqual([notBeside(m, other), shadowed(m, other)]);
      expect(snapshot(m.nodeDir)).toEqual(before);
      expect(snapshot(pkg)).toEqual(pkgBefore);
      expect(answer(m)).toBe('0.0.9');
      expect(answer(m, join(m.home, '.local/bin', LINK_NAME))).toBe('1.0.0');
    });

    it('a directory named agentpay: left as it is, the install in ~/.local/bin, both named', async () => {
      const m = machine();
      const other = join(m.nodeDir, LINK_NAME);
      mkdirSync(other);
      writeFileSync(join(other, 'keep'), 'kept\n');
      const before = snapshot(m.nodeDir);
      serve(cli('1.0.0'));
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      const local = join(m.home, '.local/bin');
      expect(result.lines.slice(1)).toEqual([
        notBeside(m, other),
        `no agentpay is on PATH (${local} is not on it): run it as ${join(local, LINK_NAME)}; Make.fun's makefun finds it there by itself`,
      ]);
      expect(snapshot(m.nodeDir)).toEqual(before);
      expect(answer(m, join(local, LINK_NAME))).toBe('1.0.0');
    });

    it('a failed run with another agentpay beside node leaves everything as it was', async () => {
      const m = machine();
      writeFileSync(join(m.nodeDir, LINK_NAME), cli('0.0.9'), { mode: 0o755 });
      const before = snapshot(m.nodeDir);
      serve(cli('3.0.0', 1));
      const result = await run(m);
      expect(result.code).toBe(1);
      expect(result.errors[0]).toMatch(
        /^agentpay install failed: the downloaded file does not answer --version \(exit 1/,
      );
      expect(snapshot(m.nodeDir)).toEqual(before);
      expect(existsSync(join(m.home, '.local'))).toBe(false);
    });

    it('an earlier install of its own, as the README places it by hand, is replaced in place', async () => {
      const m = machine();
      writeFileSync(join(m.nodeDir, FILE_NAME), cli('0.0.1'), { mode: 0o755 });
      symlinkSync(FILE_NAME, join(m.nodeDir, LINK_NAME));
      serve(cli('2.0.0'));
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      expect(result.lines.slice(1)).toEqual(['a shell finds this install by name: run agentpay']);
      expect(listing(m.nodeDir)).toEqual([LINK_NAME, FILE_NAME, 'node']);
      expect(readlinkSync(join(m.nodeDir, LINK_NAME))).toBe(FILE_NAME);
      expect(answer(m)).toBe('2.0.0');
      expect(existsSync(join(m.home, '.local'))).toBe(false);
    });

    it('a second run of the installer over its own install upgrades it in place', async () => {
      const m = machine();
      serve(cli('1.0.0'));
      expect((await run(m)).code).toBe(0);
      serve(cli('1.1.0'));
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      expect(result.lines[0]).toContain(`agentpay 1.1.0 installed: ${join(m.nodeDir, LINK_NAME)}`);
      expect(listing(m.nodeDir)).toEqual([LINK_NAME, FILE_NAME, 'node']);
      expect(answer(m)).toBe('1.1.0');
      expect(existsSync(join(m.home, '.local'))).toBe(false);
    });

    it('through a POSIX sh: the line installs in ~/.local/bin and prints both paths', async () => {
      const m = machine();
      const other = join(m.nodeDir, LINK_NAME);
      writeFileSync(other, cli('0.0.9'), { mode: 0o755 });
      const before = snapshot(m.nodeDir);
      serve(cli('1.0.0'));
      const ran = await shell(installLine(origin), m.env);
      expect(ran.status, ran.stderr).toBe(0);
      const printed = ran.stdout.trim().split('\n');
      expect(printed[0]).toContain(
        `agentpay 1.0.0 installed: ${join(m.home, '.local/bin', LINK_NAME)}`,
      );
      expect(printed.slice(1)).toEqual([notBeside(m, other), shadowed(m, other)]);
      expect(snapshot(m.nodeDir)).toEqual(before);
    });

    /** ~/.local/bin as an npm prefix of ~/.local leaves it: another package's command, a link. */
    function npmPrefixInLocal(m) {
      const local = join(m.home, '.local/bin');
      const pkg = join(m.home, '.local', 'lib', 'node_modules', 'agentpay');
      mkdirSync(local, { recursive: true });
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'bin.js'), cli('0.0.9'), { mode: 0o755 });
      symlinkSync('../lib/node_modules/agentpay/bin.js', join(local, LINK_NAME));
      return join(local, LINK_NAME);
    }
    const onlyPlace = (m, said) =>
      `agentpay install failed: ${said}, and ${join(m.home, '.local/bin')} is the only place this installer could use; it is left as it is: rename or remove it, then run this again. Nothing was installed.`;

    it.skipIf(ROOT_USER)(
      "in ~/.local/bin, a link to another program's agentpay: left byte for byte, exit 1, nothing new",
      async () => {
        const m = machine();
        chmodSync(m.nodeDir, 0o555);
        const other = npmPrefixInLocal(m);
        const homeBefore = snapshot(m.home);
        const nodeBefore = snapshot(m.nodeDir);
        serve(cli('1.0.0'));
        const result = await run(m);
        expect(result.code).toBe(1);
        expect(result.errors).toEqual([
          onlyPlace(
            m,
            `${other} is another program's agentpay, a link to ../lib/node_modules/agentpay/bin.js`,
          ),
        ]);
        expect(snapshot(m.home)).toEqual(homeBefore);
        expect(snapshot(m.nodeDir)).toEqual(nodeBefore);
      },
    );

    it('in ~/.local/bin from a shim directory, the same link stops it the same way', async () => {
      const m = machine({ nodeDirName: 'shims' });
      const other = npmPrefixInLocal(m);
      const homeBefore = snapshot(m.home);
      serve(cli('1.0.0'));
      const result = await run(m);
      expect(result.code).toBe(1);
      expect(result.errors).toEqual([
        onlyPlace(
          m,
          `${other} is another program's agentpay, a link to ../lib/node_modules/agentpay/bin.js`,
        ),
      ]);
      expect(snapshot(m.home)).toEqual(homeBefore);
      expect(listing(m.nodeDir)).toEqual(['node']);
    });

    it('in ~/.local/bin, a directory named agentpay stops it the same way', async () => {
      const m = machine({ nodeDirName: 'shims' });
      const other = join(m.home, '.local/bin', LINK_NAME);
      mkdirSync(other, { recursive: true });
      writeFileSync(join(other, 'keep'), 'kept\n');
      const homeBefore = snapshot(m.home);
      serve(cli('1.0.0'));
      const result = await run(m);
      expect(result.code).toBe(1);
      expect(result.errors).toEqual([
        onlyPlace(m, `${other} is a directory, not an earlier install of this installer`),
      ]);
      expect(snapshot(m.home)).toEqual(homeBefore);
    });

    it('in ~/.local/bin, a second run over its own install upgrades it in place', async () => {
      const m = machine({ nodeDirName: 'shims' });
      const local = join(m.home, '.local/bin');
      serve(cli('1.0.0'));
      expect((await run(m)).code).toBe(0);
      serve(cli('1.1.0'));
      const result = await run(m);
      expect(result.code, result.errors.join('\n')).toBe(0);
      expect(listing(local)).toEqual([LINK_NAME, FILE_NAME]);
      expect(readlinkSync(join(local, LINK_NAME))).toBe(FILE_NAME);
      expect(answer(m, join(local, LINK_NAME))).toBe('1.1.0');
    });

    it('when node itself runs from ~/.local/bin, there is no other place: it stops and leaves it', async () => {
      const m = machine({ nodeDirIn: join('home', '.local'), nodeDirName: 'bin' });
      expect(m.nodeDir).toBe(join(m.home, '.local/bin'));
      const other = join(m.nodeDir, LINK_NAME);
      writeFileSync(other, cli('0.0.9'), { mode: 0o755 });
      const before = snapshot(m.nodeDir);
      serve(cli('1.0.0'));
      const result = await run(m);
      expect(result.code).toBe(1);
      expect(result.errors).toEqual([
        `agentpay install failed: ${other} is another program's agentpay beside node, and ${m.nodeDir} is the only place this installer could use; it is left as it is: rename or remove it, then run this again. Nothing was installed.`,
      ]);
      expect(snapshot(m.nodeDir)).toEqual(before);
    });
  });

  describe('a failure leaves nothing new, and an earlier install as it was', () => {
    async function earlier(m) {
      serve(cli('1.0.0'));
      expect((await run(m)).code).toBe(0);
      return listing(m.nodeDir);
    }

    it('when the file does not match its checksum', async () => {
      const m = machine();
      const before = await earlier(m);
      serve(cli('6.6.6'), { checksum: `${hex(cli('2.0.0'))}  agentpay.mjs\n` });
      const result = await run(m);
      expect(result.code).toBe(1);
      expect(result.errors).toHaveLength(1);
      expect(result.errors[0]).toMatch(
        /^agentpay install failed: .*agentpay\.mjs hashes to [0-9a-f]{64}, not the [0-9a-f]{64} it must have\. Nothing was installed\.$/,
      );
      expect(listing(m.nodeDir)).toEqual(before);
      expect(answer(m)).toBe('1.0.0');
    });

    it('when the checksum or the file is not served', async () => {
      const m = machine();
      routes = new Map();
      const result = await run(m);
      expect(result.code).toBe(1);
      expect(result.errors).toEqual([
        `agentpay install failed: ${origin}/install/agentpay.mjs.sha256 answered 404. Nothing was installed.`,
      ]);
      expect(listing(m.nodeDir)).toEqual(['node']);
      expect(existsSync(join(m.home, '.local'))).toBe(false);
    });

    it('when the downloaded file does not answer --version', async () => {
      const m = machine();
      const before = await earlier(m);
      serve(cli('3.0.0', 1));
      const result = await run(m);
      expect(result.code).toBe(1);
      expect(result.errors[0]).toMatch(
        /^agentpay install failed: the downloaded file does not answer --version \(exit 1/,
      );
      expect(listing(m.nodeDir)).toEqual(before);
      expect(answer(m)).toBe('1.0.0');
    });

    it.skipIf(ROOT_USER)(
      'when it fails in a ~/.local/bin it made: that directory goes too',
      async () => {
        const m = machine();
        chmodSync(m.nodeDir, 0o555);
        serve(cli('3.0.0', 1));
        expect((await run(m)).code).toBe(1);
        expect(existsSync(join(m.home, '.local'))).toBe(false);
      },
    );

    it('when the fetch fails: says why, a refusal from every address of a name included', async () => {
      // A name with an IPv6 and an IPv4 address that both refuse: Node's fetch rejects with
      // `fetch failed`, its cause an AggregateError whose own message is empty.
      const m = machine();
      const refused = Object.assign(
        new AggregateError(
          [new Error('connect ECONNREFUSED ::1:1'), new Error('connect ECONNREFUSED 127.0.0.1:1')],
          '',
        ),
        { code: 'ECONNREFUSED' },
      );
      const result = await run(m, {
        fetchImpl: () => Promise.reject(new TypeError('fetch failed', { cause: refused })),
      });
      expect(result.code).toBe(1);
      expect(result.errors).toEqual([
        `agentpay install failed: ${origin}/install/agentpay.mjs.sha256 could not be fetched: connect ECONNREFUSED ::1:1; connect ECONNREFUSED 127.0.0.1:1. Nothing was installed.`,
      ]);
      expect(listing(m.nodeDir)).toEqual(['node']);
    });

    it('when the pinned hash is not one the api holds', async () => {
      const m = machine();
      serve(cli('1.0.0'));
      const result = await run(m, { pinnedSha256: 'f'.repeat(64) });
      expect(result.code).toBe(1);
      expect(result.errors).toEqual([
        `agentpay install failed: ${origin}/install/${'f'.repeat(64)}/agentpay.mjs answered 404. Nothing was installed.`,
      ]);
      expect(listing(m.nodeDir)).toEqual(['node']);
    });
  });

  it('takes a pinned hash: the copy stored under it, checked against it alone', async () => {
    const m = machine();
    const bytes = cli('1.5.0');
    serve(bytes, { checksum: 'not used\n' });
    const result = await run(m, { pinnedSha256: hex(bytes) });
    expect(result.code, result.errors.join('\n')).toBe(0);
    expect(answer(m)).toBe('1.5.0');
  });

  it('says it does not cover Windows yet, and how to run the file with node', async () => {
    const m = machine();
    const result = await run(m, { platform: 'win32' });
    expect(result.code).toBe(1);
    expect(result.errors).toEqual([
      `agentpay install does not cover Windows yet: download ${origin}/install/agentpay.mjs, check it against ${origin}/install/agentpay.mjs.sha256, and run it as node agentpay.mjs <verb>`,
    ]);
  });

  it('refuses a Node older than 22 before it fetches anything', async () => {
    const m = machine();
    routes = new Map();
    const result = await run(m, { nodeVersion: 'v20.11.1' });
    expect(result.errors).toEqual([
      'agentpay install failed: agentpay needs Node 22 or later; this is v20.11.1. Nothing was installed.',
    ]);
  });
});
