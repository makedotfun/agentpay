// The e2e surfaces, in run order. A surface is one node:test file under src/surfaces/; its
// entry here names what it proves and what it needs. A surface whose file does not exist yet
// skips as not built, so each surface step lands its file and never edits this one.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
// From core's source, not its dist: run.ts reads this manifest before its build step, so on a
// fresh checkout nothing it imports may need a build (env.ts imports nothing).
import { envSwitch } from '../../core/src/env.ts';
import { anvilMissingReason } from './lib/anvil.ts';
import { REPO_ROOT } from './lib/env.ts';
import type { Hint } from './lib/outcome.ts';
import { validatorMissingReason } from './lib/validator-bin.ts';

export interface SurfaceContext {
  env: NodeJS.ProcessEnv;
  hidden: boolean;
  confirmMainnet: boolean;
}

export interface SurfaceCommand {
  cmd: string;
  args: string[];
  cwd: string;
}

export interface Surface {
  name: string;
  /** Repo-relative path of the surface's node:test file. */
  file: string;
  /** What a pass proves, as the e2e summary prints it. */
  proves: string;
  /**
   * The chain this surface boots: `fork` needs anvil on PATH, `validator` solana-test-validator,
   * before it is worth starting.
   */
  needsOrigin: 'fork' | 'validator' | null;
  /** True for a surface that must paint a window: hidden runs skip it. None does today. */
  needsDisplay: boolean;
  /** Run serially; every one must exit 0 for a pass. */
  commands: SurfaceCommand[];
  /** Run-dir files this surface writes besides `<name>.log`; a `*` matches within a file name. */
  artifacts: string[];
  /** What the surface needs from the machine (keys, opt-ins, anvil): a skip reason, or null. */
  needs: (ctx: SurfaceContext) => string | null;
  /**
   * The part of `needs` a CI runner's host meets (its chain's binary, or Linux with systemd and
   * passwordless sudo): a skip reason, or null. `ciSurfaces` counts a surface whose only unmet
   * need is this one as required in CI.
   */
  hostNeeds: (env: NodeJS.ProcessEnv) => string | null;
  /** A reason to skip before anything starts: the file is not built yet, or `needs`. */
  check: (ctx: SurfaceContext) => string | null;
  /** The skip reason when the TAP stream ran zero tests. */
  tapZeroSkip: string;
  hints: Hint[];
  timeoutMs: number;
}

interface SurfaceSpec {
  name: string;
  proves: string;
  needsOrigin?: 'fork' | 'validator';
  artifacts?: string[];
  /** Extra needs, checked after the file exists and before anvil or the validator. */
  needs?: (ctx: SurfaceContext) => string | null;
  /** What the host must have that a CI runner has, checked after `needs` (default: the origin's). */
  host?: (env: NodeJS.ProcessEnv) => string | null;
  hints?: Hint[];
  timeoutMs?: number;
}

const TEN_MIN = 10 * 60_000;

const BUILD_HINT: Hint = {
  match: /ERR_MODULE_NOT_FOUND|Cannot find (?:package|module) '@agentpay\//,
  text: 'a workspace package is not built: drop --no-build, or run pnpm -r build',
};
const FORK_HINTS: Hint[] = [
  {
    match: /timeout after \d+ms waiting for anvil fork/,
    text: 'anvil never answered (see fork.log): a cold cache over a slow upstream needs AGENTPAY_FORK_RPC set to an archive RPC, then pnpm e2e:warm',
  },
  {
    match: /CODEHASH drift|PROXY_IMPL drift/,
    text: 'a pinned contract differs at FORK_BLOCK: the upstream serves other state, or the pins in packages/core/src/chain.ts are stale',
  },
];

const VALIDATOR_HINTS: Hint[] = [
  {
    match: /timeout after \d+ms waiting for solana-test-validator/,
    text: 'solana-test-validator never passed slot 0 (see solana.log and solana-ledger/validator.log): a loaded machine needs a longer boot, or another validator holds its ports',
  },
  {
    match: /solana-test-validator exited/,
    text: 'solana-test-validator died during boot (see solana.log): a genesis account file it refused, or a port taken under it',
  },
];

/** The binary a surface's chain needs, as a skip reason: anvil for a fork, the Solana validator. */
const ORIGIN_NEEDS: Record<'fork' | 'validator', (env: NodeJS.ProcessEnv) => string | null> = {
  fork: anvilMissingReason,
  validator: validatorMissingReason,
};

const CDP_ENV = ['CDP_API_KEY_ID', 'CDP_API_KEY_SECRET', 'CDP_WALLET_SECRET'] as const;

/** The opt-in `signerd-principal` takes outside CI: it makes and removes a system user. */
export const SIGNERD_OPT_IN = 'AGENTPAY_E2E_SIGNERD';

/**
 * `signerd-principal` makes a system user, a group and a systemd unit, so it runs only where that
 * is asked for: in CI, or with AGENTPAY_E2E_SIGNERD=1 on a Linux box of one's own.
 */
export function signerdOptIn(env: NodeJS.ProcessEnv): string | null {
  if (env.CI) return null;
  try {
    if (envSwitch(env, SIGNERD_OPT_IN)) return null;
  } catch (error) {
    return (error as Error).message;
  }
  return (
    `needs CI or ${SIGNERD_OPT_IN}=1 on Linux with systemd and passwordless sudo: it makes and ` +
    'removes a system user, a group and a systemd unit'
  );
}

/** What `signerdHost` reads of the machine; tests pass their own. */
export interface SignerdHost {
  platform: NodeJS.Platform;
  /** Whether systemd is the init (`/run/systemd/system` is there). */
  systemd: boolean;
  /** Whether `sudo -n -k true` succeeds: sudo with no password and no cached credential. */
  sudo: () => boolean;
}

/** The machine as `signerdHost` reads it by default. */
export function machineHost(env: NodeJS.ProcessEnv): SignerdHost {
  return {
    platform: process.platform,
    systemd: existsSync('/run/systemd/system'),
    sudo: () =>
      spawnSync('sudo', ['-n', '-k', 'true'], {
        env: { PATH: env.PATH ?? '/usr/bin:/bin' },
        stdio: 'ignore',
        timeout: 10_000,
      }).status === 0,
  };
}

/** Linux with systemd as init and passwordless sudo, or the first of them missing. */
export function signerdHost(
  env: NodeJS.ProcessEnv,
  host: SignerdHost = machineHost(env),
): string | null {
  if (host.platform !== 'linux') {
    return 'needs Linux: signer install makes a system user and a systemd unit';
  }
  if (!host.systemd) return 'needs systemd as init: signer install enables a systemd unit';
  if (!host.sudo()) return 'needs passwordless sudo (sudo -n -k true failed)';
  return null;
}

const SPECS: SurfaceSpec[] = [
  {
    name: 'unit',
    proves: 'vitest run over all packages',
    artifacts: ['unit-vitest.log', 'unit-vitest.json'],
    // The whole suite takes six and a half to ten and a half minutes on a hosted runner, by the runner's speed.
    timeoutMs: 20 * 60_000,
  },
  {
    name: 'fork-ready',
    proves: 'chain, block, code-hash pins; getChannelId on the fork equals channelIdOf',
    needsOrigin: 'fork',
    artifacts: ['fork.log', 'origin.json', 'fork.json'],
  },
  {
    name: 'signer',
    proves:
      'the built agentpay bin and the MCP signer tools offline against a loopback RPC stub: wallet new, imports, rails add, a make.fun stand-in pinned on first use, every fixture text, the proxy cases and the Make.fun matrix, pay/send refusals, scan; a legacy .key sealed and paying; a hold approved by intent; telemetry: the same six bin runs answer byte for byte with it off, on to a loopback sink, to a closed port, to an endpoint that never answers and in log mode, every posted batch v2 and schema-valid with no address, wire or RPC URL, the dead endpoints keeping a 0600 spool that status counts and flush keeps, agentpay signerd reporting a client signature as its own wallet.op while the client sends only a cli.verb screened by its scan, the built MCP server masking every key encoding in v2 mcp.message events, no detached flusher outliving the surface; agentpay signerd on a temp socket, its caps and approvals; no key encoding leaks; net.json loopback only',
    artifacts: ['signer.json', 'signer-bin.log', 'signer-mcp-server.log', 'signer-signerd.log'],
  },
  {
    name: 'sdk-pay',
    proves:
      'a 0-ETH payer pays exactly 10 USDC from WETH on the Base fork through the SDK API; 2-hop cbBTC to WETH to USDC exact-out',
    needsOrigin: 'fork',
    artifacts: ['sdk-pay.json'],
  },
  {
    name: 'serve-http',
    proves: '402 wire contract, accepts order, extras, no-store, health contract, well-known',
    needsOrigin: 'fork',
    artifacts: ['api.json'],
  },
  {
    name: 'channel',
    proves: 'metric steps 1, 2, 4 against apps/api',
    needsOrigin: 'fork',
    artifacts: ['channel.json'],
  },
  {
    name: 'metric',
    proves:
      'acceptance: steps 1 to 4 + 3b, custody at every block, humanTouches == 0, net.json loopback-only',
    needsOrigin: 'fork',
    artifacts: ['metric.json'],
    timeoutMs: 20 * 60_000,
  },
  {
    name: 'negative-pay',
    proves: 'N1 N2 N4 N5 N6 N7, concurrency',
    needsOrigin: 'fork',
    artifacts: ['negative-pay.json'],
  },
  {
    name: 'negative-channel',
    proves:
      'N3, the x402 issue #3464 withdraw watcher, settle-before-serve on a failed settle, the x402 #3730 watchdog',
    needsOrigin: 'fork',
    artifacts: ['negative-channel.json'],
  },
  {
    name: 'relay',
    proves:
      'relay mode through apps/api: the quote, a third party paid exactly X, the fee exactly to FEE, FEE_MISMATCH, replay, relay off refuses',
    needsOrigin: 'fork',
    artifacts: ['relay.json'],
  },
  {
    name: 'mcp',
    proves: 'a scripted MCP client over stdio: tools/list contract, agentpay_fetch pays /v1/echo',
    needsOrigin: 'fork',
    artifacts: ['mcp.json', 'mcp-server.log'],
  },
  {
    name: 'consumer',
    proves: 'packed tarballs install into a temp project; examples/ typecheck and run',
    artifacts: ['consumer.json', 'consumer-*.log', 'consumer-tarballs'],
  },
  {
    name: 'cdp',
    proves: 'signEvmHash-built 7702 authorization accepted on the fork',
    needsOrigin: 'fork',
    artifacts: ['cdp.json'],
    needs: ({ env }) => {
      const missing = CDP_ENV.filter((k) => !env[k]);
      return missing.length ? `needs ${missing.join(', ')}` : null;
    },
  },
  {
    name: 'solana-ready',
    proves:
      'solana-test-validator 3.1.10 from a run-made genesis: version, programs, mint, a 0-SOL payer, one sponsored transfer confirmed, solana-funds',
    needsOrigin: 'validator',
    artifacts: [
      'solana.log',
      'origin.json',
      'solana-ready.json',
      'solana-funds.json',
      'solana-genesis',
    ],
  },
  {
    name: 'solana-pay',
    proves:
      'Solana payments on solana-test-validator 3.1.10 from a 0-SOL wallet: x402 exact through the SDK (solanaExact), agentpay pay and agentpay_fetch, the sponsor paying the payee account rent once; the house-paid entry fee signed by sign-transaction against a stand-in rails file and landed by the house, the wallet-signed wire refused without the house; a fee loop stopped at the day cap (exit 7); the x402 door with exact splits; another mint held until mint_caps names it; send self-paid and relayed, relay off 404; insufficient_funds and payee_unreachable; refused payments freed after the lapse, a landed one still counted; solana-funds, humanTouches == 0, net.json loopback only, no key encoding leaked',
    needsOrigin: 'validator',
    artifacts: [
      'solana-pay.json',
      'solana-pay-bin.log',
      'solana-pay-mcp-server.log',
      'solana-payee.log',
      'solana-relay.log',
      'solana-house.log',
      'solana.log',
      'origin.json',
      'solana-funds.json',
    ],
  },
  {
    name: 'signerd-principal',
    proves:
      'agentpay signer install for a second system user: as that user the vault, the unlock secret and the ledger are unreadable, policy.json is not writable, policy set and approve through the socket are refused, and a sign inside policy succeeds as tier separate-principal; everything it made is removed',
    artifacts: ['signerd-principal.json', 'signerd-principal-bin.log'],
    needs: ({ env }) => signerdOptIn(env),
    host: (env) => signerdHost(env),
    timeoutMs: 15 * 60_000,
  },
  {
    name: 'live-smoke',
    proves: 'real Base mainnet, dust amounts',
    // a live run waits out the 900-s on-chain withdrawDelay on top of its other steps
    timeoutMs: 30 * 60_000,
    needs: ({ env, confirmMainnet }) => {
      if (env.CI) return 'live-smoke never runs in CI';
      let live: boolean;
      try {
        live = envSwitch(env, 'AGENTPAY_LIVE_SMOKE');
        // A mistyped dry-run switch must not reach the surface's choice between dry and live.
        envSwitch(env, 'AGENTPAY_SMOKE_DRY_RUN');
      } catch (error) {
        return (error as Error).message;
      }
      if (!live || !confirmMainnet) {
        return 'needs AGENTPAY_LIVE_SMOKE=1 and --confirm-mainnet (moves real funds)';
      }
      return null;
    },
  },
];

function surface(spec: SurfaceSpec): Surface {
  const file = `packages/e2e/src/surfaces/${spec.name}.test.ts`;
  const abs = join(REPO_ROOT, file);
  const origin = spec.needsOrigin;
  const hostNeeds = (env: NodeJS.ProcessEnv): string | null =>
    spec.host ? spec.host(env) : origin ? ORIGIN_NEEDS[origin](env) : null;
  const needs = (ctx: SurfaceContext): string | null => spec.needs?.(ctx) ?? hostNeeds(ctx.env);
  return {
    name: spec.name,
    file,
    proves: spec.proves,
    needsOrigin: origin ?? null,
    needsDisplay: false,
    commands: [
      {
        cmd: process.execPath,
        args: ['--test', '--test-reporter=tap', file],
        cwd: REPO_ROOT,
      },
    ],
    artifacts: spec.artifacts ?? [],
    needs,
    hostNeeds,
    check: (ctx) => (existsSync(abs) ? needs(ctx) : `surface not built yet: ${file}`),
    tapZeroSkip: `${file} ran 0 tests`,
    hints: [
      BUILD_HINT,
      ...(origin === 'fork' ? FORK_HINTS : origin === 'validator' ? VALIDATOR_HINTS : []),
    ],
    timeoutMs: spec.timeoutMs ?? TEN_MIN,
  };
}

export const SURFACES: readonly Surface[] = SPECS.map(surface);

/**
 * A CI runner as a surface's `needs` sees it: ci.yml hands the run no secret and no opt-in, and
 * never --confirm-mainnet. Its host is Ubuntu with systemd and passwordless sudo, and it installs
 * anvil 1.7.1 and Agave 3.1.10, so a surface's `hostNeeds` reason counts as met there.
 */
export const CI_CONTEXT: SurfaceContext = {
  env: { CI: 'true' },
  hidden: true,
  confirmMainnet: false,
};

/** `--require-ci`: every manifest surface whose needs CI meets, in run order. */
export function ciSurfaces(): string[] {
  return SURFACES.filter((s) => {
    if (s.needsDisplay) return false;
    const reason = s.needs(CI_CONTEXT);
    return reason === null || reason === s.hostNeeds(CI_CONTEXT.env);
  }).map((s) => s.name);
}

/**
 * What a surface left in the run dir: `<name>.log`, then each `artifacts` entry that exists, a
 * `*` entry as every run-dir name it matches, sorted.
 */
export function artifactsIn(run: string, s: Pick<Surface, 'name' | 'artifacts'>): string[] {
  let names: string[] | null = null;
  const found = new Set<string>();
  for (const entry of [`${s.name}.log`, ...s.artifacts]) {
    if (!entry.includes('*')) {
      if (existsSync(join(run, entry))) found.add(entry);
      continue;
    }
    names ??= existsSync(run) ? readdirSync(run).sort() : [];
    const parts = entry.split('*').map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'));
    const re = new RegExp(`^${parts.join('.*')}$`);
    for (const name of names) if (re.test(name)) found.add(name);
  }
  return [...found];
}
