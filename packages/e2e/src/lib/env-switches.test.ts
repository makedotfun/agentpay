// Every switch a user types (AGENTPAY_RELAY_THIRD_PARTY, AGENTPAY_LIVE_SMOKE,
// AGENTPAY_SMOKE_DRY_RUN, …) reads through core's envSwitch: 1/true/yes/on, 0/false/no/off/empty,
// anything else refused. A read compared to a string literal instead (`=== '1'`) takes `true` for
// off, and a typo for either state: AGENTPAY_SMOKE_DRY_RUN=true once ran live-smoke LIVE. The
// guard here scans the repo for such reads; the live-smoke cases run the surface itself, with no
// keys and an RPC that refuses every connection, so nothing they run can broadcast.
import { execFile } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { afterEach, describe, expect, it } from 'vitest';
import { SURFACES, type SurfaceContext } from '../manifest.ts';
import { E2E_ENV, REPO_ROOT } from './env.ts';

/**
 * The orchestrator's own markers: childEnv writes them as '1' and no user types them, so a read
 * may compare them to '1'. Nothing else belongs here.
 */
const INTERNAL = new Set<string>([E2E_ENV.flag, E2E_ENV.hidden, E2E_ENV.confirmMainnet]);

/** A switch name a key resolves to: `const KEY = 'AGENTPAY_X'`, or `{ key: 'AGENTPAY_X' }`. */
type Bindings = Map<string, Set<string>>;

interface LiteralRead {
  name: string;
  line: number;
  text: string;
}

const NAME_LITERAL = String.raw`(['"\x60])(AGENTPAY_\w+)\2`;
const CONST_BINDING = new RegExp(
  String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*${NAME_LITERAL}`,
  'g',
);
const PROP_BINDING = new RegExp(String.raw`\b([A-Za-z_$][\w$]*)\s*:\s*${NAME_LITERAL}`, 'g');
/** An AGENTPAY_* variable read off an object: `.NAME`, `['NAME']`, or `[KEY]`/`[OBJ.key]`. */
const READ =
  /\.\s*(AGENTPAY_\w+)\b|\[\s*(['"`])(AGENTPAY_\w+)\2\s*\]|\[\s*([A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)?)\s*\]/g;
/** What may follow a read before its comparison: `?.trim()`, `.toLowerCase()`, `)`, `?? ''`. */
const TAIL =
  /^(?:\s*\??\.\s*[A-Za-z_$][\w$]*\s*\((?:[^()]|\([^()]*\))*\)|\s*\)|\s*(?:\?\?|\|\|)\s*(['"`])[^'"`]*\1)*/;
const COMPARED_AFTER = /^\s*[!=]==?\s*['"`]/;
/** A literal compared before the read, a list of literals it is looked up in, or a `switch`. */
const COMPARED_BEFORE =
  /(?:(['"`])[^'"`\n]*\1\s*[!=]==?|\.(?:includes|has|indexOf)\s*\(|\bswitch\s*\()\s*(?:\(\s*)*$/;

/** `source` with every comment blanked to spaces, its newlines kept so lines still count. */
function withoutComments(source: string): string {
  let out = '';
  let quote: string | null = null;
  for (let i = 0; i < source.length; i++) {
    const c = source[i] as string;
    if (quote) {
      out += c;
      if (c === '\\' && i + 1 < source.length) out += source[++i];
      else if (c === quote) quote = null;
      continue;
    }
    if (c === '/' && (source[i + 1] === '/' || source[i + 1] === '*')) {
      const block = source[i + 1] === '*';
      const end = block ? source.indexOf('*/', i + 2) : source.indexOf('\n', i);
      const stop = end === -1 ? source.length : block ? end + 2 : end;
      out += source.slice(i, stop).replace(/[^\n]/g, ' ');
      i = stop - 1;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    out += c;
  }
  return out;
}

function bind(bindings: Bindings, key: string, name: string): void {
  const names = bindings.get(key) ?? new Set<string>();
  names.add(name);
  bindings.set(key, names);
}

/** Every key in `sources` bound to an AGENTPAY_* name, so `env[KEY]` reads resolve. */
function bindingsOf(sources: Iterable<string>): Bindings {
  const bindings: Bindings = new Map();
  for (const source of sources) {
    for (const m of source.matchAll(CONST_BINDING)) bind(bindings, m[1] as string, m[3] as string);
    for (const m of source.matchAll(PROP_BINDING)) bind(bindings, `.${m[1]}`, m[3] as string);
  }
  return bindings;
}

/**
 * Every user-typed AGENTPAY_* switch `source` compares to a string literal: `env.X === '1'`,
 * `env['X']?.toLowerCase() !== 'true'`, `'1' === env[KEY]`, `['1', 'true'].includes(env.X)`.
 * The orchestrator's INTERNAL markers pass.
 */
function literalSwitchReads(
  source: string,
  bindings: Bindings = bindingsOf([source]),
): LiteralRead[] {
  const code = withoutComments(source);
  const lines = source.split('\n');
  const found: LiteralRead[] = [];
  for (const m of code.matchAll(READ)) {
    const named = m[1] ?? m[3];
    const key = m[4] ?? '';
    const bound = bindings.get(key.includes('.') ? `.${key.split('.')[1]}` : key);
    const resolved = named ? [named] : [...(bound ?? [])];
    const user = resolved.filter((name) => !INTERNAL.has(name));
    if (user.length === 0) continue;
    const start = m.index;
    const end = start + m[0].length;
    const tail = code.slice(end).match(TAIL)?.[0] ?? '';
    const compared =
      COMPARED_AFTER.test(code.slice(end + tail.length)) ||
      COMPARED_BEFORE.test(code.slice(Math.max(0, start - 300), start).replace(/[\w$.?]*$/, ''));
    if (!compared) continue;
    const line = code.slice(0, start).split('\n').length;
    for (const name of user) found.push({ name, line, text: (lines[line - 1] ?? '').trim() });
  }
  return found;
}

/**
 * Every .ts under apps/ and packages/ that a build or the orchestrator runs: sources, and the
 * e2e surfaces (node:test programs the orchestrator runs against real systems, live-smoke among
 * them). Vitest's own *.test.ts files are left out.
 */
function scannedFiles(): string[] {
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name.endsWith('.ts')) {
        const rel = relative(REPO_ROOT, path);
        const surface = rel.startsWith(join('packages', 'e2e', 'src', 'surfaces'));
        if (!entry.name.endsWith('.test.ts') || surface) files.push(rel);
      }
    }
  };
  for (const top of ['apps', 'packages']) walk(join(REPO_ROOT, top));
  return files.sort();
}

describe('a user-typed AGENTPAY_* switch reads through envSwitch', () => {
  it('no scanned file compares one to a string literal', () => {
    const files = scannedFiles();
    expect(files).toContain('packages/e2e/src/surfaces/live-smoke.test.ts');
    expect(files).toContain('apps/api/src/config.ts');
    expect(files).toContain('packages/e2e/src/manifest.ts');
    const sources = new Map(files.map((f) => [f, readFileSync(join(REPO_ROOT, f), 'utf8')]));
    const bindings = bindingsOf(sources.values());
    const hits = [...sources].flatMap(([file, source]) =>
      literalSwitchReads(source, bindings).map((r) => `${file}:${r.line} ${r.name}: ${r.text}`),
    );
    expect(hits, 'read these with envSwitch from @agentpay/core').toEqual([]);
  });

  it("fires on live-smoke's old dry-run read", () => {
    const old =
      "const DRY_RUN = ARGS.includes('--dry-run') || process.env.AGENTPAY_SMOKE_DRY_RUN === '1';";
    expect(literalSwitchReads(old)).toEqual([
      { name: 'AGENTPAY_SMOKE_DRY_RUN', line: 1, text: old },
    ]);
  });

  it.each([
    "const LIVE_SMOKE = process.env.AGENTPAY_LIVE_SMOKE === '1';",
    "if (env.AGENTPAY_LIVE_SMOKE !== '1' || !confirmMainnet) {",
    "const on = env['AGENTPAY_X'] === 'true';",
    'const on = env["AGENTPAY_X"] == "yes";',
    "const on = process.env.AGENTPAY_X?.trim().toLowerCase() === 'true';",
    "const on = (env.AGENTPAY_X ?? '').toLowerCase() === 'on';",
    "const on = '1' === process.env.AGENTPAY_X;",
    "const on = ['1', 'true'].includes(env.AGENTPAY_X ?? '');",
    "const KEY = 'AGENTPAY_X';\nconst on = process.env[KEY] === '1';",
    "const ENV = { dryRun: 'AGENTPAY_X' } as const;\nconst on = env[ENV.dryRun] !== '0';",
    "switch (env.AGENTPAY_X) {\n  case 'on':\n}",
    "const on =\n  process.env.AGENTPAY_X\n    ?.toLowerCase() === 'true';",
  ])('fires on %j', (source) => {
    expect(literalSwitchReads(source).map((r) => r.name)).toEqual([
      source.includes('AGENTPAY_LIVE_SMOKE') ? 'AGENTPAY_LIVE_SMOKE' : 'AGENTPAY_X',
    ]);
  });

  it.each([
    "const on = envSwitch(env, 'AGENTPAY_SMOKE_DRY_RUN');",
    "if (env.AGENTPAY_E2E !== '1') return;",
    "const confirmed = process.env[E2E_ENV.confirmMainnet] === '1';",
    "const hidden = env['AGENTPAY_E2E_HIDDEN'] === '1';",
    "const env = { AGENTPAY_RELAY_THIRD_PARTY: '1', AGENTPAY_SMOKE_DRY_RUN: 'true' };",
    "const names = (env.AGENTPAY_FAULTS ?? '').split(',');",
    "const url = process.env.AGENTPAY_SMOKE_RPC_URL || 'https://mainnet.base.org';",
    "// once: process.env.AGENTPAY_SMOKE_DRY_RUN === '1'",
    "/* env.AGENTPAY_X === 'true' */ const x = 1;",
    "const raw = env[name]?.trim() ?? '';\nif (raw === '') return false;",
  ])('passes %j', (source) => {
    const bindings = bindingsOf([
      source,
      "export const E2E_ENV = { flag: 'AGENTPAY_E2E', confirmMainnet: 'AGENTPAY_E2E_CONFIRM_MAINNET' };",
    ]);
    expect(literalSwitchReads(source, bindings)).toEqual([]);
  });
});

const LIVE_SMOKE = fileURLToPath(new URL('../surfaces/live-smoke.test.ts', import.meta.url));
/** Discard on loopback: were a connection ever dialled, it is refused, never Base mainnet. */
const NO_RPC = 'http://127.0.0.1:9';
const DRY_RUN_SKIP = '# SKIP --dry-run: stops before step 1, the first broadcast';

interface SmokeRun {
  code: number;
  out: string;
  /** live-smoke.json: written only by a run past the gate. */
  record: { mode: string; rpc: string } | null;
}

const runs: string[] = [];
afterEach(() => {
  for (const run of runs.splice(0)) rmSync(run, { recursive: true, force: true });
});

/**
 * live-smoke run by hand with `--confirm-mainnet` and `switches` in an env built from nothing:
 * no AGENTPAY_SMOKE_KEYS (so no key is ever parsed, let alone signs), no CI, and an RPC on a
 * closed loopback port.
 */
async function liveSmoke(switches: Record<string, string>): Promise<SmokeRun> {
  const run = mkdtempSync(join(tmpdir(), 'env-switches-'));
  runs.push(run);
  const env: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    [E2E_ENV.run]: run,
    AGENTPAY_SMOKE_RPC_URL: NO_RPC,
    ...switches,
  };
  const args = ['--test-reporter=tap', LIVE_SMOKE, '--confirm-mainnet'];
  let code = 0;
  let out: string;
  try {
    ({ stdout: out } = await promisify(execFile)(process.execPath, args, { env, cwd: REPO_ROOT }));
  } catch (err) {
    const e = err as { code: number; stdout: string; stderr: string };
    code = e.code;
    out = `${e.stdout}${e.stderr}`;
  }
  const file = join(run, 'live-smoke.json');
  return { code, out, record: existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : null };
}

describe('live-smoke reads AGENTPAY_LIVE_SMOKE and AGENTPAY_SMOKE_DRY_RUN as switches', () => {
  it('AGENTPAY_SMOKE_DRY_RUN=true runs dry: every live step skipped, never a live run', async () => {
    const r = await liveSmoke({ AGENTPAY_LIVE_SMOKE: '1', AGENTPAY_SMOKE_DRY_RUN: 'true' });
    expect(r.record?.mode).toBe('dry-run');
    expect(r.record?.rpc).toBe(NO_RPC);
    expect(r.out).toContain(DRY_RUN_SKIP);
    // No keys: the preflight fails at them, before any RPC is dialled.
    expect(r.out).toContain('AGENTPAY_SMOKE_KEYS is unset');
    expect(r.code).not.toBe(0);
  }, 60_000);

  it('AGENTPAY_LIVE_SMOKE=yes opens the gate', async () => {
    const r = await liveSmoke({ AGENTPAY_LIVE_SMOKE: 'yes', AGENTPAY_SMOKE_DRY_RUN: 'on' });
    expect(r.record?.mode).toBe('dry-run');
    expect(r.out).toContain(DRY_RUN_SKIP);
  }, 60_000);

  it('AGENTPAY_LIVE_SMOKE=0 skips at the gate', async () => {
    const r = await liveSmoke({ AGENTPAY_LIVE_SMOKE: '0', AGENTPAY_SMOKE_DRY_RUN: '1' });
    expect(r.record).toBeNull();
    expect(r.out).toContain('# SKIP needs AGENTPAY_LIVE_SMOKE=1 and --confirm-mainnet');
    expect(r.code).toBe(0);
  }, 60_000);

  it.each([
    ['AGENTPAY_SMOKE_DRY_RUN', { AGENTPAY_LIVE_SMOKE: '1', AGENTPAY_SMOKE_DRY_RUN: 'maybe' }],
    ['AGENTPAY_LIVE_SMOKE', { AGENTPAY_LIVE_SMOKE: 'ture', AGENTPAY_SMOKE_DRY_RUN: '1' }],
  ])(
    'a mistyped %s fails the run before any key is read',
    async (name, switches) => {
      const r = await liveSmoke(switches);
      expect(r.code).not.toBe(0);
      expect(r.out).toContain(
        `${name} must be one of 1, true, yes, on, 0, false, no, off or empty, got '${switches[name as keyof typeof switches]}'`,
      );
      expect(r.out).not.toContain('AGENTPAY_SMOKE_KEYS is unset');
      expect(r.record).toBeNull();
    },
    60_000,
  );
});

describe("the manifest's live-smoke gate reads the same switches", () => {
  const liveSmoke = SURFACES.find((s) => s.name === 'live-smoke');
  const needs = (env: NodeJS.ProcessEnv, confirmMainnet = true): string | null => {
    const ctx: SurfaceContext = { env, hidden: true, confirmMainnet };
    return liveSmoke ? liveSmoke.needs(ctx) : 'no live-smoke surface';
  };

  it('opens on 1, true, yes or on with --confirm-mainnet', () => {
    for (const on of ['1', 'true', 'YES', ' on ']) {
      expect(needs({ AGENTPAY_LIVE_SMOKE: on }), on).toBeNull();
    }
    expect(needs({ AGENTPAY_LIVE_SMOKE: 'true', AGENTPAY_SMOKE_DRY_RUN: 'true' })).toBeNull();
  });

  it('stays shut when off, without --confirm-mainnet, or in CI', () => {
    for (const off of ['0', 'false', '', undefined]) {
      expect(needs({ AGENTPAY_LIVE_SMOKE: off })).toMatch(/^needs AGENTPAY_LIVE_SMOKE=1/);
    }
    expect(needs({ AGENTPAY_LIVE_SMOKE: '1' }, false)).toMatch(/^needs AGENTPAY_LIVE_SMOKE=1/);
    expect(needs({ AGENTPAY_LIVE_SMOKE: '1', CI: 'true' })).toBe('live-smoke never runs in CI');
  });

  it('refuses a mistyped switch, naming it', () => {
    expect(needs({ AGENTPAY_LIVE_SMOKE: 'ture' })).toBe(
      "AGENTPAY_LIVE_SMOKE must be one of 1, true, yes, on, 0, false, no, off or empty, got 'ture'",
    );
    expect(needs({ AGENTPAY_LIVE_SMOKE: '1', AGENTPAY_SMOKE_DRY_RUN: 'maybe' })).toBe(
      "AGENTPAY_SMOKE_DRY_RUN must be one of 1, true, yes, on, 0, false, no, off or empty, got 'maybe'",
    );
  });
});
