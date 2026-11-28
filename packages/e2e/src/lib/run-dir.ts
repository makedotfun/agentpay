import { randomBytes } from 'node:crypto';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readlinkSync,
  renameSync,
  type Stats,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { E2E_ENV, REPO_ROOT } from './env.ts';

/** Every run dir lives here, and `latest` is only ever repointed here. */
export const E2E_TMP: string = join(REPO_ROOT, '.tmp', 'e2e');

/** `YYYYMMDD-HHMMSS` in UTC, so run dirs sort by start time on any machine. */
export function runStamp(at: Date = new Date()): string {
  const iso = at.toISOString(); // 2026-11-05T23:31:00.000Z
  return `${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}`;
}

/** A fresh `<base>/<YYYYMMDD-HHMMSS>-<rand>/` for one pass. */
export function createRunDir(base: string = E2E_TMP, at: Date = new Date()): string {
  const dir = join(base, `${runStamp(at)}-${randomBytes(3).toString('hex')}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Point `<base>/latest` at `run`, atomically (a temp link renamed over the old one). Refused
 * unless `run` sits directly under `base`: a run dir the caller chose elsewhere never steals
 * the pointer. A real directory squatting on `latest` is moved aside, never deleted.
 */
export function repointLatest(run: string, base: string = E2E_TMP): boolean {
  const target = resolve(run);
  if (dirname(target) !== resolve(base)) return false;
  const latest = join(base, 'latest');
  const st = lstatOrNull(latest);
  if (st && !st.isSymbolicLink()) {
    renameSync(latest, join(base, `latest.stale-${runStamp()}-${randomBytes(2).toString('hex')}`));
  }
  const tmp = join(base, `.latest.${process.pid}.${randomBytes(3).toString('hex')}`);
  symlinkSync(basename(target), tmp);
  try {
    renameSync(tmp, latest);
  } catch (err) {
    unlinkSync(tmp);
    throw err;
  }
  return true;
}

/**
 * The run dir a hand-run script should use: `AGENTPAY_E2E_RUN` when set (created if missing),
 * else wherever `latest` points (a symlink, or a pointer file holding a path), else
 * `<base>/local/`. A dangling `latest` falls through to `local`, never to a crash.
 */
export function runDir(env: NodeJS.ProcessEnv = process.env, base: string = E2E_TMP): string {
  const explicit = env[E2E_ENV.run];
  if (explicit) {
    mkdirSync(explicit, { recursive: true });
    return resolve(explicit);
  }
  const latest = latestRunDir(base);
  if (latest) return latest;
  const local = join(base, 'local');
  mkdirSync(local, { recursive: true });
  return local;
}

/** Where `<base>/latest` points, or null when it is missing, dangling or not a directory. */
export function latestRunDir(base: string = E2E_TMP): string | null {
  const latest = join(base, 'latest');
  const st = lstatOrNull(latest);
  if (!st) return null;
  let target: string;
  if (st.isSymbolicLink()) target = readlinkSync(latest);
  else if (st.isFile()) target = readFileSync(latest, 'utf8').trim();
  else if (st.isDirectory()) return latest;
  else return null;
  const dir = isAbsolute(target) ? target : join(base, target);
  return existsSync(dir) && statSync(dir).isDirectory() ? dir : null;
}

function lstatOrNull(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}
