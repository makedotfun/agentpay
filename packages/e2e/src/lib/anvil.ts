// Kept free of workspace imports: the orchestrator reads it before `pnpm -r build` has run.
import { spawnSync } from 'node:child_process';

/** The anvil every fork surface pins: `foundryup -i 1.7.1`. */
export const ANVIL_VERSION = '1.7.1';

/** The `anvil --version` on PATH (`1.7.1`), or null when there is none. */
export function anvilVersion(env: NodeJS.ProcessEnv = process.env): string | null {
  const r = spawnSync('anvil', ['--version'], { encoding: 'utf8', env });
  if (r.error || r.status !== 0) return null;
  return /Version: (\d+\.\d+\.\d+)/.exec(r.stdout)?.[1] ?? null;
}

/** Why no fork can start here, or null: anvil missing or not the pinned version. */
export function anvilMissingReason(env: NodeJS.ProcessEnv = process.env): string | null {
  const found = anvilVersion(env);
  if (found === ANVIL_VERSION) return null;
  const want = `anvil ${ANVIL_VERSION} not on PATH`;
  return found ? `${want} (found ${found}: foundryup -i ${ANVIL_VERSION})` : want;
}
