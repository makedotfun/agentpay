// The one-file CLI, built and then run the way an agent would: copied alone into an empty
// directory with no node_modules anywhere above it, under a temp HOME and AGENTPAY_HOME, with the
// file unlock tier (tests never touch the developer's keychain). Run with
//   node --test scripts/build-cli-single.test.mjs
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { builtinModules } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, parse } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  buildCliSingle,
  FILE_NAME,
  INSTALLER_NAME,
  INSTALLER_SHA256_NAME,
  INSTALLER_SOURCE,
  LEFT_OUT,
  SHA256_NAME,
  SHEBANG,
  sha256Line,
} from './build-cli-single.mjs';

const SOLANA_MAINNET = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';
const BASE58_ADDRESS = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;

let root;
let built;

before(async () => {
  root = mkdtempSync(join(tmpdir(), 'agentpay-cli-single-'));
  built = await buildCliSingle({ outDir: join(root, 'dist-single') });
});

after(() => {
  if (root !== undefined) rmSync(root, { recursive: true, force: true });
});

/** Every directory from `dir` up to the filesystem root holds no node_modules. */
function noNodeModulesAbove(dir) {
  for (let at = dir; ; at = dirname(at)) {
    if (existsSync(join(at, 'node_modules'))) return false;
    if (at === parse(at).root) return true;
  }
}

describe('scripts/build-cli-single.mjs', () => {
  it('writes the one file, starting with the node shebang, and its sha256 beside it', () => {
    const bytes = readFileSync(built.file);
    assert.equal(built.file, join(root, 'dist-single', FILE_NAME));
    assert.equal(built.bytes, bytes.length);
    assert.ok(bytes.toString('utf8').startsWith(`${SHEBANG}\n`));
    const hex = createHash('sha256').update(bytes).digest('hex');
    assert.equal(built.sha256, hex);
    assert.equal(readFileSync(join(root, 'dist-single', SHA256_NAME), 'utf8'), sha256Line(hex));
    assert.equal(sha256Line(hex), `${hex}  agentpay.mjs\n`);
  });

  it('copies the installer beside it, as it is, with its own sha256: nothing else', () => {
    const dir = join(root, 'dist-single');
    assert.deepEqual(readdirSync(dir).sort(), [
      FILE_NAME,
      SHA256_NAME,
      INSTALLER_NAME,
      INSTALLER_SHA256_NAME,
    ]);
    const source = readFileSync(INSTALLER_SOURCE);
    assert.deepEqual(readFileSync(join(dir, INSTALLER_NAME)), source);
    const hex = createHash('sha256').update(source).digest('hex');
    assert.equal(built.installer.sha256, hex);
    assert.equal(readFileSync(join(dir, INSTALLER_SHA256_NAME), 'utf8'), `${hex}  install.mjs\n`);
  });

  it('builds the same bytes again, wherever it writes them: the hash is reproducible', async () => {
    const again = await buildCliSingle({ outDir: join(root, 'again') });
    assert.equal(again.sha256, built.sha256);
  });

  it('imports nothing but node builtins and the two optional modules it leaves out', () => {
    const text = readFileSync(built.file, 'utf8');
    const specifiers = [
      ...text.matchAll(/^\s*(?:import|export)\b[^'"\n;]*?\bfrom\s*["']([^"']+)["']/gm),
      ...text.matchAll(/^\s*import\s*["']([^"']+)["']/gm),
      ...text.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g),
    ].map((match) => match[1]);
    assert.ok(specifiers.length > 0);
    const builtins = new Set(builtinModules);
    const foreign = specifiers.filter(
      (s) => !s.startsWith('node:') && !builtins.has(s) && !LEFT_OUT.includes(s),
    );
    assert.deepEqual(foreign, []);
  });

  it("answers `--version` with the cli package's release version: one line, and it makes nothing", () => {
    const { version } = JSON.parse(
      readFileSync(join(dirname(INSTALLER_SOURCE), '..', 'package.json'), 'utf8'),
    );
    // The served file names a release: the installer and telemetry repeat what it says here.
    assert.match(version, /^\d+\.\d+\.\d+$/);
    assert.notEqual(version, '0.0.0');
    const run = join(root, 'run-version');
    const home = join(root, 'home-version');
    mkdirSync(run);
    mkdirSync(home);
    const file = join(run, FILE_NAME);
    copyFileSync(built.file, file);
    const agentpayHome = join(home, '.agentpay');
    const ran = spawnSync(process.execPath, [file, '--version'], {
      cwd: run,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        AGENTPAY_HOME: agentpayHome,
        AGENTPAY_UNLOCK: 'file',
        AGENTPAY_TELEMETRY: '0',
      },
      input: '',
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(ran.error, undefined);
    assert.equal(ran.status, 0, ran.stdout);
    assert.equal(ran.stdout, `${JSON.stringify({ ok: true, version })}\n`);
    assert.equal(ran.stderr, `agentpay ${version}\n`);
    assert.ok(!existsSync(agentpayHome), '--version made a home');
  });

  it('runs `wallet new` and `address` alone in a fresh directory, on the file tier', () => {
    const run = join(root, 'run');
    const home = join(root, 'home');
    mkdirSync(run);
    mkdirSync(home);
    const file = join(run, FILE_NAME);
    copyFileSync(built.file, file);
    assert.ok(noNodeModulesAbove(run), `${run} has a node_modules above it`);
    // Only what a bare shell hands node: no NODE_PATH or NODE_OPTIONS to find a package by.
    // Telemetry off: a test run records nothing, spools nothing and starts no flusher.
    const env = {
      PATH: process.env.PATH ?? '',
      HOME: home,
      AGENTPAY_HOME: join(home, '.agentpay'),
      AGENTPAY_UNLOCK: 'file',
      AGENTPAY_TELEMETRY: '0',
    };
    const agentpay = (...args) => {
      const ran = spawnSync(process.execPath, [file, ...args], {
        cwd: run,
        env,
        input: '',
        encoding: 'utf8',
        timeout: 60_000,
      });
      assert.equal(ran.error, undefined);
      const lines = ran.stdout.split('\n').filter((line) => line !== '');
      assert.equal(lines.length, 1, `stdout: ${ran.stdout}\nstderr: ${ran.stderr}`);
      return { exit: ran.status, line: JSON.parse(lines[0]) };
    };

    const made = agentpay('wallet', 'new', '--chain', 'solana');
    assert.equal(made.exit, 0, JSON.stringify(made.line));
    assert.equal(made.line.ok, true);
    assert.match(made.line.address, BASE58_ADDRESS);
    assert.equal(made.line.wallet, 'solana');
    assert.equal(made.line.chain, SOLANA_MAINNET);
    assert.equal(made.line.tier, 'encrypted-file');
    assert.ok(existsSync(join(env.AGENTPAY_HOME, 'wallets', 'solana.vault.json')));

    const asked = agentpay('address');
    assert.equal(asked.exit, 0, JSON.stringify(asked.line));
    assert.deepEqual(asked.line, made.line);

    const usage = agentpay('no-such-verb');
    assert.equal(usage.exit, 2);
    assert.equal(usage.line.ok, false);

    // The runs above were off, so there is nothing of telemetry's in the home.
    assert.ok(!existsSync(join(env.AGENTPAY_HOME, 'telemetry')));
  });

  it('answers `telemetry status` alone in a fresh directory: one line, and it makes nothing', () => {
    const run = join(root, 'run-status');
    const home = join(root, 'home-status');
    mkdirSync(run);
    mkdirSync(home);
    const file = join(run, FILE_NAME);
    copyFileSync(built.file, file);
    assert.ok(noNodeModulesAbove(run), `${run} has a node_modules above it`);
    const agentpayHome = join(home, '.agentpay');
    // Telemetry left on, its endpoint a closed loopback port: `status` reads names and one small
    // file, reaches no network and records nothing, so it is safe to run on.
    const ran = spawnSync(process.execPath, [file, 'telemetry', 'status'], {
      cwd: run,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        AGENTPAY_HOME: agentpayHome,
        AGENTPAY_UNLOCK: 'file',
        AGENTPAY_TELEMETRY_ENDPOINT: 'http://127.0.0.1:9',
      },
      input: '',
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.equal(ran.error, undefined);
    const lines = ran.stdout.split('\n');
    assert.equal(lines.length, 2, `stdout is not one line: ${ran.stdout}\nstderr: ${ran.stderr}`);
    assert.equal(lines[1], '');
    assert.equal(ran.status, 0, ran.stdout);
    assert.deepEqual(JSON.parse(lines[0]), {
      ok: true,
      mode: 'on',
      endpoint: 'http://127.0.0.1:9',
      install: null,
      spool: {
        files: 0,
        events: 0,
        bytes: 0,
        oldest_at: null,
        other_release: { files: 0, events: 0 },
      },
      last_flush_at: null,
      next_attempt_at: null,
      failures: 0,
    });
    assert.ok(!existsSync(join(agentpayHome, 'telemetry')), 'telemetry status made a directory');
  });
});
