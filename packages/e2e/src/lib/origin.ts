import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { E2E_ENV, e2eMarkers } from './env.ts';

export const ORIGIN_FILE = 'origin.json';

/** One process a launcher started for this run: where it listens and how to find it. */
export interface OriginProcess {
  /** Its front door, e.g. `http://127.0.0.1:53111`. */
  origin: string;
  port: number;
  pid: number;
  /** Log file name under the run dir. */
  log: string;
  startedAt: string;
  surface: string | null;
  [key: string]: unknown;
}

/**
 * `<run>/origin.json`: the run's record of each process it launched. The top-level keys describe
 * the fork (the origin every other process talks to); `processes` holds each launched process by
 * name, so a hand-run smoke can join the run from this file alone.
 */
export interface OriginDoc {
  origin: string | null;
  mode: 'local' | 'live';
  hidden: boolean;
  port: number | null;
  dataDir: string;
  env: Record<string, string>;
  startedAt: string;
  pid: number | null;
  artifacts: string[];
  processes: Record<string, OriginProcess>;
}

export function readOrigin(run: string): OriginDoc | null {
  const file = join(run, ORIGIN_FILE);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, 'utf8')) as OriginDoc;
}

/**
 * Record a launched process in `<run>/origin.json` (written atomically). The `fork` entry also
 * sets the top-level origin, port and pid.
 */
export function recordOrigin(
  run: string,
  name: string,
  proc: OriginProcess,
  env: NodeJS.ProcessEnv = process.env,
): OriginDoc {
  const prev = readOrigin(run);
  const doc: OriginDoc = prev ?? {
    origin: null,
    mode: 'local',
    hidden: env[E2E_ENV.hidden] === '1',
    port: null,
    dataDir: run,
    env: e2eMarkers(env),
    startedAt: proc.startedAt,
    pid: null,
    artifacts: [],
    processes: {},
  };
  doc.processes[name] = proc;
  if (name === 'fork') {
    doc.origin = proc.origin;
    doc.port = proc.port;
    doc.pid = proc.pid;
  }
  if (!doc.artifacts.includes(proc.log)) doc.artifacts.push(proc.log);
  const file = join(run, ORIGIN_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(doc, null, 2)}\n`);
  renameSync(tmp, file);
  return doc;
}
