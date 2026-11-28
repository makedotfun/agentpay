// The `consumer` surface proves an agent consumes the published shape natively, and that
// examples/ never rots. The packages the examples name are packed (`pnpm pack`) into the run dir,
// examples/ is copied to a temp project outside the repo, and each example `npm install`s from
// the tarballs and typechecks with its own tsc; mcp-config's installed `agentpay-mcp` bin answers
// an MCP handshake with the thirteen tools, and solana-signer's installed `agentpay` bin answers
// `address` on an empty home with exit 3 and one JSON line (both with telemetry off).
// @agentpay/telemetry, which the cli, mcp and wallet tarballs depend on, is packed and installed
// from its own tarball. Installing is the one phase that reaches a registry, for the third-party deps:
// it is logged to net.jsonl/net.json as `consumer:install`. The runtime phase runs under the net
// tripwire as `consumer:run`, loopback only: pay-anyone, as installed, pays payee B (serve() on
// the fork) and a re-run with its PAYMENT_ID returns the same receipt. Without a fork that half
// skips with the reason. paid-api is typechecked only: it serves network 'base' alone.
//
// No package of this project is on the npm registry, and the names `agentpay` and `@agentpay/*`
// there belong to someone else: a documented command that lets npm look one up would install a
// stranger's code. So the examples install into an npm cache of their own, which then holds every
// third-party package and no `agentpay` or `@agentpay/*` entry, and each page's install line, read
// from the page itself, runs again in a fresh folder with `--offline` against that cache: a line
// that leaves out a tarball one of its packages needs fails there. A scan of the shipped docs
// catches an install line no row covers and any command that names agentpay by its registry name.
import assert from 'node:assert/strict';
import { execFileSync, type SpawnSyncReturns, spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, dirname, join, relative, resolve, sep } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ADDR } from '@agentpay/core';
import { type Served, serve } from '@agentpay/serve';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import express from 'express';
import { type Address, erc20Abi, parseEther } from 'viem';
import { type ForkContext, fundEth, fundWeth } from '../fixtures/fund.ts';
import { freshRoles, readKeys } from '../fixtures/keys.ts';
import { loadL1FeeFixture } from '../fixtures/l1fee.ts';
import { E2E_ENV, REPO_ROOT } from '../lib/env.ts';
import { type Fork, forkSkipReason, startFork } from '../lib/fork.ts';
import { appendNet, writeNet } from '../lib/net-log.ts';
import { registryFetchOfWallet } from '../lib/registry-fetch.ts';
import { runDir } from '../lib/run-dir.ts';
import { spawnHidden } from '../lib/spawn.ts';

const SURFACE = 'consumer';
/** The net.jsonl label of each phase: only install may leave loopback. */
const PHASE = { install: `${SURFACE}:install`, run: `${SURFACE}:run` } as const;
const EXAMPLES_DIR = join(REPO_ROOT, 'examples');
const TRIPWIRE = fileURLToPath(new URL('../lib/net-tripwire.ts', import.meta.url));
/** How an example's package.json names a packed tarball. */
const TARBALL_DEP = /^file:\.\.\/tarballs\/(agentpay-([a-z]+)-[^/]+\.tgz)$/;
/** What `npm install` brings in besides the tarballs; never copied into the temp project. */
const NOT_COPIED = new Set(['node_modules', 'tarballs', 'package-lock.json', 'agentpay-data']);
const MCP_TOOLS = [
  'agentpay_channel_close',
  'agentpay_exit',
  'agentpay_fetch',
  'agentpay_pay',
  'agentpay_quote',
  'agentpay_sign_message',
  'agentpay_sign_transaction',
  'agentpay_status',
  'agentpay_wallet_create',
  'agentpay_wallet_import',
  'agentpay_wallet_list',
  'agentpay_wallet_register',
  'agentpay_wallet_use',
];
/** The package every run's telemetry comes from: the cli, mcp and wallet tarballs depend on it. */
const TELEMETRY = '@agentpay/telemetry';
const AMOUNT_USDC = '1';
const AMOUNT_UNITS = 1_000_000n;
const MAX_SELL_WETH = '0.001';
const PAYER_WETH = parseEther('0.01');
const DELEGATED_CODE = `0xef0100${ADDR.CALIBUR.slice(2)}`.toLowerCase();

/** A page that documents installing from the tarballs, and what its install must leave. */
interface DocInstall {
  /** The page, from the repo root. Its one shell `npm install` line is the row's command. */
  page: string;
  /** The bin the install provides: on the prefix's bin for `-g`, else in node_modules/.bin. */
  bin?: string;
  /** The page's own line that runs the installed bin's `address`, on an empty home. */
  address?: RegExp;
}

/** Every page with a tarball install line; the scan below fails on one that is not here. */
const DOC_INSTALLS: readonly DocInstall[] = [
  { page: 'packages/core/README.md' },
  { page: 'packages/sdk/README.md' },
  { page: 'packages/serve/README.md' },
  { page: 'packages/mcp/README.md', bin: 'agentpay-mcp' },
  { page: 'examples/README.md' },
  { page: 'examples/mcp-config/README.md', bin: 'agentpay-mcp' },
  {
    page: 'examples/solana-signer/README.md',
    bin: 'agentpay',
    address: /^\.\/node_modules\/\.bin\/agentpay address(?=\s|$)/,
  },
];
/** What the public copy ships of the docs: the pages the scan reads. */
const KEPT_DOCS = [
  'README.md',
  'TELEMETRY.md',
  'docs',
  'examples',
  'packages',
  'apps/api',
  'deploy/signerd',
  'scripts',
];
/** Directories the scan never enters: installs, build output, packed tarballs. */
const NOT_DOCS = new Set(['node_modules', 'dist', 'dist-single', 'tarballs', '.tmp', 'coverage']);
/** An `npm install` (or `npm i`, `npm ci`) anywhere on a shell line. */
const NPM_INSTALL = /(?:^|[\s;&|(])npm (?:install|i|ci)(?=\s|$)/;
/** A packed agentpay tarball named on a command line. */
const TARBALL_ARG = /agentpay-[a-z{][^\s]*\.tgz/;
/** A registry request for `agentpay` or `@agentpay/*` (its metadata or a tarball). */
const AGENTPAY_REQUEST = /\/(?:@agentpay(?:%2f|\/)|agentpay(?:\/|$))/i;

interface Example {
  name: string;
  /** Packed tarball file name → the package it holds. */
  tarballs: Map<string, string>;
  typecheck: boolean;
}

interface Tarball {
  file: string;
  bytes: number;
  sha256: string;
}

/** JSON with bigints as decimal strings. */
function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
}

/** The repo's examples, each with the tarballs its package.json installs from. */
function examples(): Example[] {
  return readdirSync(EXAMPLES_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && existsSync(join(EXAMPLES_DIR, d.name, 'package.json')))
    .map((d) => {
      const dir = join(EXAMPLES_DIR, d.name);
      const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as {
        dependencies?: Record<string, string>;
        devDependencies?: Record<string, string>;
      };
      const tarballs = new Map<string, string>();
      for (const [name, spec] of Object.entries({
        ...manifest.dependencies,
        ...manifest.devDependencies,
      })) {
        const m = TARBALL_DEP.exec(spec);
        if (!m) continue;
        const [, file = '', pkg = ''] = m;
        assert.equal(name, `@agentpay/${pkg}`, `${d.name}: ${name} installs from ${spec}`);
        tarballs.set(file, name);
      }
      return { name: d.name, tarballs, typecheck: existsSync(join(dir, 'tsconfig.json')) };
    });
}

/** The env a consumer's tools see: this process's, without the npm_* pnpm set for its scripts. */
function consumerEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (!/^npm_/i.test(key)) env[key] = value;
  }
  return { ...env, ...extra };
}

/** `pnpm` through the pnpm that runs the orchestrator, else the one on PATH (run.ts's rule). */
function pnpmCommand(): { cmd: string; pre: string[] } {
  const execpath = process.env.npm_execpath;
  if (execpath && /\.c?js$/.test(execpath)) return { cmd: process.execPath, pre: [execpath] };
  if (execpath && basename(execpath).startsWith('pnpm')) return { cmd: execpath, pre: [] };
  return { cmd: 'pnpm', pre: [] };
}

function logTail(path: string, lines = 15): string {
  if (!existsSync(path)) return '(no log)';
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim() && !/^\[(?:spawn|exit) /.test(l))
    .slice(-lines)
    .join('\n');
}

/** Runs one command to its exit under the run's process accounting; throws with its log tail. */
async function sh(
  run: string,
  log: string,
  cmd: string,
  args: readonly string[],
  opts: { cwd: string; env?: NodeJS.ProcessEnv },
): Promise<string> {
  const child = spawnHidden(cmd, args, {
    run,
    log,
    cwd: opts.cwd,
    env: opts.env ?? consumerEnv(),
    label: `${SURFACE}: ${basename(cmd)} ${args.join(' ')}`.slice(0, 120),
    surface: SURFACE,
  });
  const { code, signal } = await child.exited;
  if (code !== 0) {
    throw new Error(
      `${basename(cmd)} ${args.join(' ')} exited ${code ?? signal} (see ${log}):\n${logTail(child.logPath)}`,
    );
  }
  return child.logPath;
}

function sha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

/** The manifest inside a packed tarball. */
function packedManifest(tgz: string): Record<string, unknown> {
  return JSON.parse(
    execFileSync('tar', ['-xzOf', tgz, 'package/package.json'], { encoding: 'utf8' }),
  ) as Record<string, unknown>;
}

/** Each fenced shell block of a page, as trimmed logical lines (a trailing `\` joins the next). */
function shellBlocks(text: string): string[][] {
  const blocks: string[][] = [];
  for (const m of text.matchAll(/^[ \t]*```(?:sh|bash|shell|zsh)[^\n]*\n([\s\S]*?)^[ \t]*```/gm)) {
    const lines: string[] = [];
    let carry = '';
    for (const raw of (m[1] ?? '').split('\n')) {
      if (/\\\s*$/.test(raw)) {
        carry += `${raw.replace(/\\\s*$/, '').trim()} `;
        continue;
      }
      const line = (carry + raw.trim()).trim();
      carry = '';
      if (line) lines.push(line);
    }
    blocks.push(lines);
  }
  return blocks;
}

interface InstallLine {
  line: string;
  /** The block's `pnpm … pack` line above it, if any. */
  pack?: string;
  /** The lines above it in its block that the reader's shell runs first: all but pnpm's. */
  setup: string[];
}

/** Every shell `npm install` line of a page, with the pack and setup lines its block runs first. */
function installLines(text: string): InstallLine[] {
  const out: InstallLine[] = [];
  for (const block of shellBlocks(text)) {
    block.forEach((line, i) => {
      if (line.startsWith('#') || !NPM_INSTALL.test(line)) return;
      const above = block.slice(0, i).filter((l) => !l.startsWith('#'));
      out.push({
        line,
        pack: above.find((l) => /\bpnpm\b.*\spack(?=\s|$)/.test(l)),
        setup: above.filter((l) => !/^pnpm\s/.test(l)),
      });
    });
  }
  return out;
}

/** The kept docs' `.md` files, from the repo root. */
function keptDocs(): string[] {
  const out: string[] = [];
  const walk = (rel: string): void => {
    const at = join(REPO_ROOT, rel);
    if (!existsSync(at)) return;
    if (!lstatSync(at).isDirectory()) {
      if (rel.endsWith('.md')) out.push(rel);
      return;
    }
    for (const d of readdirSync(at, { withFileTypes: true })) {
      if (d.isSymbolicLink() || (d.isDirectory() && NOT_DOCS.has(d.name))) continue;
      walk(join(rel, d.name));
    }
  };
  for (const root of KEPT_DOCS) walk(root);
  return out.sort();
}

/**
 * Every `agentpay` and `@agentpay/*` npm put under `dir`, nested copies included, as the
 * lockfile's keys (`node_modules/@agentpay/sdk/node_modules/@agentpay/core`).
 */
function agentpayInstalls(dir: string, rel = ''): string[] {
  const nm = join(dir, rel, 'node_modules');
  if (!existsSync(nm)) return [];
  const found: string[] = [];
  const visit = (key: string, isAgentpay: boolean): void => {
    if (isAgentpay) found.push(key);
    if (!lstatSync(join(dir, key)).isSymbolicLink()) found.push(...agentpayInstalls(dir, key));
  };
  for (const d of readdirSync(nm, { withFileTypes: true })) {
    const key = rel ? `${rel}/node_modules/${d.name}` : `node_modules/${d.name}`;
    if (d.name.startsWith('.')) continue;
    if (d.name.startsWith('@')) {
      for (const s of readdirSync(join(nm, d.name))) {
        visit(`${key}/${s}`, d.name === '@agentpay');
      }
    } else {
      visit(key, d.name === 'agentpay');
    }
  }
  return found;
}

/** The env the `agentpay` bin runs in here: fresh homes, file unlock, telemetry off. */
function signerEnv(home: string, user: string): NodeJS.ProcessEnv {
  mkdirSync(user, { recursive: true });
  // The caller's AGENTPAY_* settings (a dev's home or key) stay out; the e2e markers stay in.
  const markers: readonly string[] = Object.values(E2E_ENV);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(consumerEnv())) {
    if (!key.startsWith('AGENTPAY_') || markers.includes(key)) env[key] = value;
  }
  return {
    ...env,
    [E2E_ENV.flag]: '1',
    [E2E_ENV.run]: run,
    [E2E_ENV.surface]: PHASE.run,
    AGENTPAY_HOME: home,
    HOME: user,
    AGENTPAY_UNLOCK: 'file',
    // A test run records nothing, spools nothing and starts no flusher.
    AGENTPAY_TELEMETRY: '0',
  };
}

/** One `agentpay address` answer on an empty home: exit 3 and exactly one JSON line. */
function assertNoWallet(ran: SpawnSyncReturns<string>, home: string, what: string): void {
  assert.equal(ran.error, undefined, `${what} did not run: ${ran.error?.message}`);
  assert.equal(ran.status, 3, `${what} exited ${ran.status}: ${ran.stdout}${ran.stderr}`);
  const lines = ran.stdout.split('\n');
  assert.equal(lines.length, 2, `stdout is not exactly one line: ${JSON.stringify(ran.stdout)}`);
  assert.equal(lines[1], '', 'stdout does not end its one line with a newline');
  const line = JSON.parse(lines[0] ?? '') as Record<string, unknown>;
  assert.equal(line.ok, false);
  assert.equal(line.exit, 3);
  assert.equal(line.rule, 'no_wallet');
  assert.ok(!existsSync(join(home, 'telemetry')), 'a run with telemetry off left telemetry files');
}

const run = runDir();
const work = mkdtempSync(join(tmpdir(), 'ape2e-'));
const packDir = join(run, `${SURFACE}-tarballs`);
const all = examples();
/** The npm cache the examples' installs fill, and the documented lines then install from offline. */
const npmCache = join(work, 'npm-cache');
const record: {
  work: string;
  registry?: string;
  tarballs: Tarball[];
  installed: Record<string, Record<string, string>>;
  typechecked: string[];
  mcpTools?: string[];
  signer?: { exit: number | null; stdout: string; stderr: string };
  /** Each documented install line as run offline, and the @agentpay/* it installed. */
  docs?: Record<
    string,
    { line: string; global: boolean; installed: Record<string, string>; address?: string }
  >;
  payment?: {
    payer: Address;
    payeeB: Address;
    payeeUrl: string;
    paymentId: string;
    receipt: Record<string, unknown>;
    resumed: Record<string, unknown>;
  };
  skipped?: string;
} = { work, tarballs: [], installed: {}, typechecked: [] };
let installedAll = false;

after(() => {
  writeFileSync(join(run, `${SURFACE}.json`), json(record));
  rmSync(work, { recursive: true, force: true });
});

test('pnpm pack writes every tarball examples/ installs from, with no workspace: protocol left', async () => {
  const packages = new Map<string, string>();
  for (const example of all) {
    for (const [file, name] of example.tarballs) packages.set(file, name);
  }
  assert.ok(packages.size > 0, 'no example installs from ../tarballs');
  for (const name of new Set(packages.values())) {
    const dist = join(REPO_ROOT, 'packages', name.replace('@agentpay/', ''), 'dist');
    assert.ok(existsSync(dist), `${name} is not built (${dist}): run pnpm -r build first`);
  }

  rmSync(packDir, { recursive: true, force: true });
  mkdirSync(packDir, { recursive: true });
  const pnpm = pnpmCommand();
  const filters = [...new Set(packages.values())].sort().flatMap((name) => ['--filter', name]);
  await sh(
    run,
    `${SURFACE}-pack.log`,
    pnpm.cmd,
    [...pnpm.pre, '-r', ...filters, 'pack', '--pack-destination', packDir],
    { cwd: REPO_ROOT, env: process.env },
  );

  for (const [file, name] of [...packages].sort()) {
    const tgz = join(packDir, file);
    assert.ok(existsSync(tgz), `pnpm pack wrote no ${file} for ${name} in ${packDir}`);
    const manifest = packedManifest(tgz);
    assert.equal(manifest.name, name);
    const deps = { ...(manifest.dependencies as Record<string, string> | undefined) };
    const workspace = Object.entries(deps).filter(([, spec]) => spec.startsWith('workspace:'));
    assert.deepEqual(workspace, [], `${file} still pins workspace: dependencies`);
    record.tarballs.push({ file, bytes: lstatSync(tgz).size, sha256: sha256(tgz) });
  }

  // Each example installs from a tarball every @agentpay/* its tarballs depend on (telemetry, which
  // the cli, mcp and wallet tarballs name): npm would otherwise look for it on the registry.
  for (const example of all) {
    const own = new Set(example.tarballs.values());
    for (const [file, name] of example.tarballs) {
      const deps = Object.keys(
        (packedManifest(join(packDir, file)).dependencies as Record<string, string> | undefined) ??
          {},
      );
      const missing = deps.filter((dep) => dep.startsWith('@agentpay/') && !own.has(dep));
      assert.deepEqual(missing, [], `${example.name}: ${name} needs these from a tarball too`);
    }
  }
  assert.ok(
    new Set(packages.values()).has(TELEMETRY),
    `no example installs ${TELEMETRY} from a tarball`,
  );
});

test('examples/ copies to a temp project outside the repo, beside the tarballs', () => {
  assert.ok(record.tarballs.length > 0, 'nothing was packed');
  const rel = relative(REPO_ROOT, realpathSync(work));
  assert.ok(rel.startsWith(`..${sep}`), `${work} is inside the repo: node would resolve its deps`);
  cpSync(EXAMPLES_DIR, work, {
    recursive: true,
    filter: (src) => !NOT_COPIED.has(basename(src)),
  });
  cpSync(packDir, join(work, 'tarballs'), { recursive: true });
  for (const example of all) {
    assert.ok(existsSync(join(work, example.name, 'package.json')), `${example.name} not copied`);
  }
});

test('npm install: each example installs @agentpay/* from the tarballs alone (the install phase is the only one that reaches a registry)', async () => {
  assert.ok(existsSync(join(work, 'tarballs')), 'the temp project has no tarballs');
  const registry = execFileSync('npm', ['config', 'get', 'registry'], {
    cwd: work,
    env: consumerEnv(),
    encoding: 'utf8',
  }).trim();
  record.registry = registry;
  const url = new URL(registry);
  appendNet(run, {
    at: new Date().toISOString(),
    pid: process.pid,
    surface: PHASE.install,
    origin: url.origin,
    host: url.hostname,
    allowed: true,
  });
  writeNet(run);

  for (const example of all) {
    const dir = join(work, example.name);
    await sh(
      run,
      `${SURFACE}-install-${example.name}.log`,
      'npm',
      ['install', '--no-audit', '--no-fund'],
      { cwd: dir, env: consumerEnv({ npm_config_cache: npmCache }) },
    );
    const lock = JSON.parse(readFileSync(join(dir, 'package-lock.json'), 'utf8')) as {
      packages: Record<string, { resolved?: string; link?: boolean }>;
    };
    const installed: Record<string, string> = {};
    for (const [key, entry] of Object.entries(lock.packages)) {
      const name = /(?:^|\/)node_modules\/(@agentpay\/[^/]+)$/.exec(key)?.[1];
      if (!name) continue;
      assert.ok(!entry.link, `${example.name}: ${key} is a link, not a tarball install`);
      assert.match(
        entry.resolved ?? '',
        /^file:\.\.\/tarballs\/agentpay-[a-z]+-[^/]+\.tgz$/,
        `${example.name}: ${key} resolved from ${entry.resolved}`,
      );
      installed[key] = entry.resolved as string;
      const at = join(dir, key);
      assert.ok(!lstatSync(at).isSymbolicLink(), `${example.name}: ${key} is a symlink`);
      assert.ok(
        relative(REPO_ROOT, realpathSync(at)).startsWith(`..${sep}`),
        `${example.name}: ${key} resolves into the repo`,
      );
    }
    for (const name of new Set(example.tarballs.values())) {
      assert.ok(
        installed[`node_modules/${name}`],
        `${example.name}: ${name} is not in its lockfile`,
      );
    }
    record.installed[example.name] = installed;
  }
  installedAll = true;
});

test(`${TELEMETRY} as installed is its own tarball's copy, never a link, and the one its dependents load`, () => {
  assert.ok(installedAll, 'the examples did not install');
  const naming = all.filter((e) => [...e.tarballs.values()].includes(TELEMETRY));
  assert.ok(naming.length > 0, `no example installs ${TELEMETRY}`);
  for (const example of naming) {
    const dir = join(work, example.name);
    const file = [...example.tarballs].find(([, name]) => name === TELEMETRY)?.[0];
    const key = `node_modules/${TELEMETRY}`;
    assert.equal(
      record.installed[example.name]?.[key],
      `file:../tarballs/${file}`,
      `${example.name}: ${key} did not install from ${file}`,
    );
    // npm deduped it: no dependent carries a nested copy of its own.
    const nested = Object.keys(record.installed[example.name] ?? {}).filter(
      (k) => k !== key && k.endsWith(`/${key}`),
    );
    assert.deepEqual(nested, [], `${example.name}: ${TELEMETRY} is installed more than once`);
    const at = join(dir, key);
    assert.ok(!lstatSync(at).isSymbolicLink(), `${example.name}: ${key} is a symlink`);
    // What node resolves the package to from the example (as its dependents do): that copy.
    const resolved = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `process.stdout.write(import.meta.resolve(${JSON.stringify(`${TELEMETRY}/switch`)}))`,
      ],
      { cwd: dir, env: consumerEnv(), encoding: 'utf8' },
    );
    const path = realpathSync(fileURLToPath(resolved));
    assert.ok(
      path.startsWith(`${realpathSync(at)}${sep}`),
      `${example.name}: ${TELEMETRY}/switch resolves to ${path}`,
    );
  }
});

test('@agentpay/sdk as installed exports fromCdpAccount and loads without the optional peer @coinbase/cdp-sdk', () => {
  assert.ok(installedAll, 'the examples did not install');
  const dir = join(work, 'pay-anyone');
  assert.ok(
    !existsSync(join(dir, 'node_modules', '@coinbase', 'cdp-sdk')),
    'npm installed the optional peer @coinbase/cdp-sdk',
  );
  const out = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      [
        "const sdk = await import('@agentpay/sdk');",
        'const missing = await sdk.createCdpClient().then(() => null, (e) => e.message);',
        'console.log(JSON.stringify({ fromCdpAccount: typeof sdk.fromCdpAccount, missing }));',
      ].join('\n'),
    ],
    { cwd: dir, env: consumerEnv(), encoding: 'utf8' },
  );
  const seen = JSON.parse(out.trim().split('\n').at(-1) ?? '{}') as {
    fromCdpAccount: string;
    missing: string | null;
  };
  assert.equal(seen.fromCdpAccount, 'function');
  assert.match(seen.missing ?? '', /needs the optional peer @coinbase\/cdp-sdk/);
});

for (const { name } of all.filter((e) => e.typecheck)) {
  test(`tsc --noEmit: examples/${name} typechecks against the installed packages`, async () => {
    assert.ok(installedAll, 'the examples did not install');
    const dir = join(work, name);
    const tsc = join(dir, 'node_modules', '.bin', 'tsc');
    assert.ok(existsSync(tsc), `examples/${name} installed no tsc of its own`);
    await sh(run, `${SURFACE}-tsc-${name}.log`, tsc, ['--noEmit', '-p', '.'], { cwd: dir });
    record.typechecked.push(name);
  });
}

test('every example with a tsconfig.json is typechecked here', () => {
  const typed = all.filter((e) => e.typecheck).map((e) => e.name);
  for (const name of ['pay-anyone', 'paid-api']) {
    assert.ok(typed.includes(name), `examples/${name} has no tsconfig.json`);
  }
  assert.deepEqual([...record.typechecked].sort(), typed.sort());
});

test('mcp-config: the agentpay-mcp bin npm installed answers an MCP handshake with the thirteen tools', async () => {
  assert.ok(installedAll, 'the examples did not install');
  const dir = join(work, 'mcp-config');
  const bin = join(dir, 'node_modules', '.bin', 'agentpay-mcp');
  assert.ok(existsSync(bin), 'mcp-config installed no agentpay-mcp bin');
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: ['--import', TRIPWIRE, realpathSync(bin)],
    cwd: dir,
    env: consumerEnv({
      [E2E_ENV.surface]: PHASE.run,
      AGENTPAY_BASE_RPC_URL: 'http://127.0.0.1:9',
      AGENTPAY_PRIVATE_KEY: `0x${randomBytes(32).toString('hex')}`,
      AGENTPAY_BUDGET_PER_CALL: '0.25',
      AGENTPAY_BUDGET_PER_DAY: '5',
      AGENTPAY_HOME: join(work, 'mcp-home'),
      HOME: join(work, 'mcp-user'),
      AGENTPAY_UNLOCK: 'file',
      AGENTPAY_TELEMETRY: '0',
    }) as Record<string, string>,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'agentpay-e2e-consumer', version: '0.0.0' });
  try {
    await client.connect(transport);
    assert.equal(client.getServerVersion()?.name, 'agentpay');
    const { tools } = await client.listTools();
    record.mcpTools = tools.map((t) => t.name).sort();
    assert.deepEqual(record.mcpTools, MCP_TOOLS);
  } finally {
    await client.close();
  }
});

test('solana-signer: the agentpay bin npm installed answers address on an empty home with exit 3 and one JSON line', () => {
  assert.ok(installedAll, 'the examples did not install');
  const dir = join(work, 'solana-signer');
  const bin = join(dir, 'node_modules', '.bin', 'agentpay');
  assert.ok(existsSync(bin), 'solana-signer installed no agentpay bin');
  const home = join(work, 'signer-home');
  const ran = spawnSync(process.execPath, ['--import', TRIPWIRE, realpathSync(bin), 'address'], {
    cwd: dir,
    env: signerEnv(home, join(work, 'signer-user')),
    encoding: 'utf8',
    timeout: 60_000,
  });
  record.signer = { exit: ran.status, stdout: ran.stdout, stderr: ran.stderr };
  assertNoWallet(ran, home, 'agentpay address');
});

test('docs: every shipped page with a tarball install line is a row here, and no shell line fetches agentpay or @agentpay/* by its registry name', () => {
  const rows = new Set(DOC_INSTALLS.map((r) => r.page));
  const pages = keptDocs();
  for (const page of rows) assert.ok(pages.includes(page), `${page} is not a shipped doc page`);
  const unlisted: string[] = [];
  const byName: string[] = [];
  for (const page of pages) {
    const text = readFileSync(join(REPO_ROOT, page), 'utf8');
    if (!rows.has(page) && installLines(text).some((l) => TARBALL_ARG.test(l.line))) {
      unlisted.push(page);
    }
    for (const line of shellBlocks(text).flat()) {
      const fetched = line.startsWith('#') ? null : registryFetchOfWallet(line);
      if (fetched !== null) byName.push(`${page}: ${line} (fetches ${fetched})`);
    }
  }
  assert.deepEqual(
    unlisted,
    [],
    'these pages install from the tarballs and are no row of DOC_INSTALLS',
  );
  assert.deepEqual(
    byName,
    [],
    'these lines let a package manager fetch agentpay from the registry',
  );
});

let cacheClean = false;

test('the npm cache the examples filled holds no registry entry for agentpay or @agentpay/*', () => {
  assert.ok(installedAll, 'the examples did not install');
  const index = join(npmCache, '_cacache', 'index-v5');
  assert.ok(existsSync(index), `npm wrote no cache index at ${index}`);
  const keys: string[] = [];
  const walk = (dir: string): void => {
    for (const d of readdirSync(dir, { withFileTypes: true })) {
      const at = join(dir, d.name);
      if (d.isDirectory()) {
        walk(at);
        continue;
      }
      // An index line is `<hash>\t<entry JSON>`.
      for (const l of readFileSync(at, 'utf8').split('\n')) {
        const tab = l.indexOf('\t');
        if (tab >= 0) keys.push((JSON.parse(l.slice(tab + 1)) as { key: string }).key);
      }
    }
  };
  walk(index);
  assert.ok(keys.length > 0, 'the npm cache holds nothing');
  const asked = keys.filter((key) => {
    const url = /https?:\/\/\S+/.exec(key)?.[0];
    return url !== undefined && AGENTPAY_REQUEST.test(new URL(url).pathname);
  });
  assert.deepEqual(asked, [], 'an example install asked the registry for an agentpay package');
  cacheClean = true;
});

for (const row of DOC_INSTALLS) {
  test(`docs: ${row.page}, its install line run offline installs every @agentpay/* from the tarballs${row.address ? ', and its address line answers on an empty home' : ''}`, async () => {
    assert.ok(cacheClean, 'the npm cache is not proved free of agentpay entries');
    const text = readFileSync(join(REPO_ROOT, row.page), 'utf8');
    const found = installLines(text);
    assert.equal(
      found.length,
      1,
      `${row.page} holds ${found.length} shell npm install lines, not one: ${found.map((f) => f.line).join(' | ')}`,
    );
    const install = found[0] as InstallLine;
    const slug = row.page.replace(/(?:\/README)?\.md$/, '').replace(/[^\w-]+/g, '-');
    // The reader's disk: this repo's checkout, where the page's pack line writes the tarballs,
    // and beside it whatever project of the reader's own the page cds into.
    const reader = mkdtempSync(join(work, `doc-${slug}-`));
    const root = join(reader, 'agentpay');
    mkdirSync(root);
    const fileOf = new Map(
      all.flatMap((e) => [...e.tarballs].map(([file, name]) => [name, file] as const)),
    );
    // With no pack line of its own, the line is an example's: examples/README.md packs for it.
    let tarballDir = join(root, 'examples', 'tarballs');
    let packed = [...fileOf.keys()];
    if (install.pack) {
      const dest = /--pack-destination\s+"?\$PWD\/([^"\s]+)"?/.exec(install.pack)?.[1];
      assert.ok(dest, `${row.page}: its pack line writes to no "$PWD/<dir>": ${install.pack}`);
      tarballDir = join(root, dest);
      packed = [...install.pack.matchAll(/--filter\s+(@agentpay\/[\w-]+)/g)].map(
        (m) => m[1] as string,
      );
      assert.ok(packed.length > 0, `${row.page}: its pack line packs nothing: ${install.pack}`);
    }
    mkdirSync(tarballDir, { recursive: true });
    for (const name of packed) {
      const file = fileOf.get(name);
      assert.ok(file, `${row.page} packs ${name}, which no example installs, so none was packed`);
      cpSync(join(packDir, file), join(tarballDir, file));
    }
    const cds = [...install.setup, install.line].flatMap((l) =>
      [...l.matchAll(/(?:^|&&|;)\s*cd\s+([^\s;&|]+)/g)].map((m) => m[1] as string),
    );
    for (const to of cds) {
      const example = /^examples\/([\w-]+)$/.exec(to)?.[1];
      if (!example) continue;
      cpSync(join(EXAMPLES_DIR, example), join(root, 'examples', example), {
        recursive: true,
        filter: (src) => !NOT_COPIED.has(basename(src)),
      });
    }
    const cwd = resolve(root, ...cds);
    const global = /(?:^|\s)(?:-g|--global)(?=\s|$)/.test(install.line);
    // A local install in the checkout's root would be npm writing into the pnpm workspace.
    assert.ok(global || cwd !== root, `${row.page}: its npm install runs in the repo root`);
    if (!existsSync(cwd)) {
      assert.ok(
        relative(root, cwd).startsWith(`..${sep}`),
        `${row.page}: the line runs in ${relative(root, cwd)}, which this repo does not hold`,
      );
      mkdirSync(cwd, { recursive: true });
      writeFileSync(
        join(cwd, 'package.json'),
        json({ name: 'my-app', version: '0.0.0', private: true }),
      );
    }

    // --offline with the run's own cache: npm may take a third-party package from it, and any
    // agentpay package a tarball does not provide fails as not cached instead of being fetched.
    const prefix = join(reader, 'global');
    const env = consumerEnv({
      npm_config_cache: npmCache,
      npm_config_offline: 'true',
      npm_config_audit: 'false',
      npm_config_fund: 'false',
      npm_config_update_notifier: 'false',
      ...(global ? { npm_config_prefix: prefix } : {}),
    });
    const script = [...install.setup, install.line].join('\n');
    await sh(run, `${SURFACE}-doc-${slug}.log`, 'bash', ['-e', '-c', script], { cwd: root, env });

    const installDir = global ? join(prefix, 'lib') : cwd;
    const keys = agentpayInstalls(installDir);
    assert.ok(keys.length > 0, `${row.page}: the line installed no @agentpay/* in ${installDir}`);
    // Each installed copy carries its tarball's package.json byte for byte.
    const manifests = new Map<string, string>();
    for (const file of readdirSync(tarballDir).filter((f) => f.endsWith('.tgz'))) {
      const tgz = join(tarballDir, file);
      const text = execFileSync('tar', ['-xzOf', tgz, 'package/package.json'], {
        encoding: 'utf8',
      });
      manifests.set((JSON.parse(text) as { name: string }).name, text);
    }
    // npm keeps no lockfile for a global tree; a local one says where each copy resolved from.
    const lockPath = join(installDir, 'node_modules', '.package-lock.json');
    assert.ok(global || existsSync(lockPath), `${row.page}: npm wrote no ${lockPath}`);
    const lock = global
      ? {}
      : (
          JSON.parse(readFileSync(lockPath, 'utf8')) as {
            packages: Record<string, { resolved?: string; link?: boolean }>;
          }
        ).packages;
    const installed: Record<string, string> = {};
    for (const key of keys) {
      assert.ok(!/(?:^|\/)node_modules\/agentpay$/.test(key), `${row.page}: npm installed ${key}`);
      assert.ok(
        !lstatSync(join(installDir, key)).isSymbolicLink(),
        `${row.page}: ${key} is a link, not a tarball install`,
      );
      const name = key.slice(key.lastIndexOf('@agentpay/'));
      const manifest = readFileSync(join(installDir, key, 'package.json'), 'utf8');
      assert.equal(
        manifest,
        manifests.get(name),
        `${row.page}: ${key} is not the copy in ${tarballDir} (no tarball there holds ${name}?)`,
      );
      if (global) {
        installed[key] = `the package.json of ${name}'s tarball`;
        continue;
      }
      const entry = lock[key];
      assert.ok(entry, `${row.page}: ${key} is installed and not in npm's lockfile`);
      assert.ok(!entry.link, `${row.page}: ${key} is a link, not a tarball install`);
      const spec = entry.resolved ?? '';
      assert.match(
        spec,
        /^file:.*agentpay-[a-z]+-[^/]+\.tgz$/,
        `${row.page}: ${key} resolved from ${spec || 'nowhere'}`,
      );
      const from = resolve(installDir, spec.slice('file:'.length));
      assert.ok(
        existsSync(from) && realpathSync(dirname(from)) === realpathSync(tarballDir),
        `${row.page}: ${key} came from ${from}, not from ${tarballDir}`,
      );
      installed[key] = spec;
    }
    if (row.bin) {
      const bin = global
        ? join(prefix, 'bin', row.bin)
        : join(cwd, 'node_modules', '.bin', row.bin);
      assert.ok(existsSync(bin), `${row.page}: the install put no ${row.bin} at ${bin}`);
    }

    let address: string | undefined;
    if (row.address) {
      const pattern = row.address;
      const line = shellBlocks(text)
        .flat()
        .find((l) => pattern.test(l));
      assert.ok(line, `${row.page} no longer holds a line matching ${pattern}`);
      const home = join(reader, 'agentpay-home');
      const base = signerEnv(home, join(reader, 'user'));
      const ran = spawnSync('bash', ['-c', line], {
        cwd,
        env: {
          ...base,
          NODE_OPTIONS:
            `${base.NODE_OPTIONS ?? ''} --import=${pathToFileURL(TRIPWIRE).href}`.trim(),
        },
        encoding: 'utf8',
        timeout: 60_000,
      });
      address = ran.stdout;
      assertNoWallet(ran, home, `${row.page}: ${line}`);
    }
    record.docs = {
      ...record.docs,
      [row.page]: {
        line: install.line,
        global,
        installed,
        ...(address === undefined ? {} : { address }),
      },
    };
  });
}

const skip = await forkSkipReason(process.env);
if (skip) record.skipped = `pay-anyone on the fork: ${skip}`;

test('pay-anyone, as installed, pays payee B (serve() on the fork) exactly 1 USDC from WETH; a re-run with its PAYMENT_ID returns the same receipt', {
  skip: skip ?? false,
}, async () => {
  assert.ok(installedAll, 'the examples did not install');
  let fork: Fork | null = null;
  let served: Served | null = null;
  let server: Server | null = null;
  const errors: string[] = [];
  try {
    fork = await startFork({ run });
    const ctx: ForkContext = { rpcUrl: fork.rpcUrl, client: fork.client, run };
    const roles = await freshRoles({ run, client: fork.client });
    const keys = readKeys(run)?.sets.find((s) => s.roles.B.address === roles.B.address);
    assert.ok(keys, 'keys.json lacks the roles freshRoles just wrote');
    await fundEth(ctx, roles, 'B');
    await fundWeth(ctx, roles.A.address, PAYER_WETH);

    // Payee B: serve() with B as receiver and executor, L1 priced from the recorded fixture.
    const calibur = loadL1FeeFixture().txs.find((t) => t.kind.startsWith('Calibur execute'));
    assert.ok(calibur, 'the L1 fee fixture has no Calibur execute tx');
    served = serve(
      {
        network: 'base-fork',
        rpcUrl: fork.rpcUrl,
        receiver: roles.B.address,
        executorKey: keys.roles.B.privateKey,
        routes: { 'POST /v1/invoice/:id': { price: '$1', description: 'an invoice' } },
        dataDir: join(work, 'payee-b'),
        // A decimal string: serve's schema refuses the bigint its input type admits.
        l1FeeFixture: { l1Fee: calibur.l1FeeUpperBoundWei.toString() },
        reconcileIntervalMs: 0,
      },
      { onError: (error) => errors.push(error instanceof Error ? error.message : String(error)) },
    );
    await served.ready;
    const app = express().use(served.router);
    const listening = app.listen(0, '127.0.0.1');
    server = listening;
    await new Promise<void>((resolve, reject) => {
      listening.once('listening', resolve);
      listening.once('error', reject);
    });
    const payeeUrl = `http://127.0.0.1:${(listening.address() as AddressInfo).port}`;

    const usdcOf = (owner: Address): Promise<bigint> =>
      ctx.client.readContract({
        address: ADDR.USDC,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [owner],
      });
    const before = await usdcOf(roles.B.address);
    const paymentId = `ap_consumer_${randomBytes(12).toString('hex')}`;
    const dir = join(work, 'pay-anyone');
    const env = consumerEnv({
      [E2E_ENV.surface]: PHASE.run,
      AGENTPAY_PRIVATE_KEY: keys.roles.A.privateKey,
      AGENTPAY_BASE_RPC_URL: fork.rpcUrl,
      AGENTPAY_HOME: join(work, 'payer-home'),
      PAYEE_URL: payeeUrl,
      AMOUNT_USDC,
      MAX_SELL_WETH,
      PAYMENT_ID: paymentId,
    });
    const payOnce = async (log: string): Promise<Record<string, unknown>> => {
      const path = await sh(run, log, process.execPath, ['--import', TRIPWIRE, 'main.ts'], {
        cwd: dir,
        env,
      });
      const line = logTail(path, 50)
        .split('\n')
        .reverse()
        .find((l) => l.startsWith('{'));
      assert.ok(line, `pay-anyone printed no receipt (see ${log})`);
      return JSON.parse(line) as Record<string, unknown>;
    };

    const receipt = await payOnce(`${SURFACE}-pay-anyone.log`);
    assert.equal(receipt.paymentId, paymentId);
    assert.equal(
      receipt.status,
      'settled',
      `receipt ${json(receipt)}; serve: ${errors.join('; ')}`,
    );
    assert.equal(receipt.received, AMOUNT_UNITS.toString());
    assert.equal((await usdcOf(roles.B.address)) - before, AMOUNT_UNITS);
    assert.equal(await ctx.client.getBalance({ address: roles.A.address }), 0n, 'A holds ETH');
    const code = await ctx.client.getCode({ address: roles.A.address });
    assert.equal(code?.toLowerCase(), DELEGATED_CODE, 'A is not delegated to Calibur');

    const resumed = await payOnce(`${SURFACE}-pay-anyone-rerun.log`);
    assert.deepEqual(resumed, receipt, 'the re-run did not return the first receipt');
    assert.equal((await usdcOf(roles.B.address)) - before, AMOUNT_UNITS, 'the re-run paid again');

    record.payment = {
      payer: roles.A.address,
      payeeB: roles.B.address,
      payeeUrl,
      paymentId,
      receipt,
      resumed,
    };
    assert.deepEqual(errors, [], 'serve reported failures');
  } finally {
    const open = server;
    if (open) {
      await new Promise<void>((resolve) => {
        open.close(() => resolve());
        open.closeAllConnections();
      });
    }
    await served?.close();
    await fork?.stop();
  }
});
