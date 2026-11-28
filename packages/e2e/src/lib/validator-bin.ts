// Kept free of workspace imports: the orchestrator reads it before `pnpm -r build` has run.
import { spawnSync } from 'node:child_process';

/** The Agave release every validator surface pins: `agave-install init 3.1.10`. */
export const SOLANA_VERSION = '3.1.10';

/** The binary a validator surface launches; it ships in the Agave release tarball. */
export const VALIDATOR_BIN = 'solana-test-validator';

/** The `solana-test-validator --version` on PATH (`3.1.10`), or null when there is none. */
export function validatorVersion(env: NodeJS.ProcessEnv = process.env): string | null {
  const r = spawnSync(VALIDATOR_BIN, ['--version'], { encoding: 'utf8', env });
  if (r.error || r.status !== 0) return null;
  return /solana-test-validator (\d+\.\d+\.\d+)/.exec(r.stdout)?.[1] ?? null;
}

/** Why no validator can start here, or null: the binary missing or not the pinned version. */
export function validatorMissingReason(env: NodeJS.ProcessEnv = process.env): string | null {
  const found = validatorVersion(env);
  if (found === SOLANA_VERSION) return null;
  const want = `${VALIDATOR_BIN} ${SOLANA_VERSION} not on PATH`;
  return found ? `${want} (found ${found}: agave-install init ${SOLANA_VERSION})` : want;
}
