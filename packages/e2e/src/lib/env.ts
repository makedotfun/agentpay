import { fileURLToPath } from 'node:url';

/** The repo root: every run dir, log and surface path resolves from here, never from the cwd. */
export const REPO_ROOT: string = fileURLToPath(new URL('../../../../', import.meta.url)).replace(
  /\/$/,
  '',
);

/** Env the orchestrator hands every child: a script tells it runs under e2e from these alone. */
export const E2E_ENV = {
  /** `1` in every e2e child. */
  flag: 'AGENTPAY_E2E',
  /** The run dir: logs, origin.json, net.json and every other artifact land here. */
  run: 'AGENTPAY_E2E_RUN',
  /** `1` unless `--show`: no surface may open a window or steal focus. */
  hidden: 'AGENTPAY_E2E_HIDDEN',
  /** The surface a child belongs to, so its spawns are tagged for the survivor sweep. */
  surface: 'AGENTPAY_E2E_SURFACE',
  /** `1` only under `--confirm-mainnet`: the live-smoke surface refuses to move funds without it. */
  confirmMainnet: 'AGENTPAY_E2E_CONFIRM_MAINNET',
} as const;

export interface ChildEnvOptions {
  run: string;
  surface?: string;
  hidden?: boolean;
  confirmMainnet?: boolean;
  extra?: Record<string, string>;
}

/** The env for one e2e child: the caller's env plus the e2e markers. */
export function childEnv(
  opts: ChildEnvOptions,
  base: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base, [E2E_ENV.flag]: '1', [E2E_ENV.run]: opts.run };
  if (opts.hidden ?? true) env[E2E_ENV.hidden] = '1';
  else delete env[E2E_ENV.hidden];
  if (opts.surface) env[E2E_ENV.surface] = opts.surface;
  if (opts.confirmMainnet) env[E2E_ENV.confirmMainnet] = '1';
  else delete env[E2E_ENV.confirmMainnet];
  return { ...env, ...opts.extra };
}

/** The e2e markers alone, for origin.json: the env a hand-run smoke needs to join this run. */
export function e2eMarkers(env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const out: Record<string, string> = {};
  for (const name of Object.values(E2E_ENV)) {
    const value = env[name];
    if (value !== undefined) out[name] = value;
  }
  return out;
}

/** The surface this process runs for, when the orchestrator started it. */
export function currentSurface(env: NodeJS.ProcessEnv = process.env): string | null {
  return env[E2E_ENV.surface] || null;
}
