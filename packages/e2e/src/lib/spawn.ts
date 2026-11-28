import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  appendFileSync,
  closeSync,
  createWriteStream,
  existsSync,
  openSync,
  readFileSync,
  type WriteStream,
} from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { currentSurface } from './env.ts';

/** Every e2e spawn appends one line here, so the orchestrator can sweep what outlived its surface. */
export const PIDS_FILE = 'pids.jsonl';

export interface SpawnHiddenOptions {
  /** The run dir: the log and pids.jsonl land here. */
  run: string;
  /** Log file name under the run dir, appended: stdout and stderr both land in it. */
  log: string;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Names the process in logs, pids.jsonl and errors. Defaults to the command. */
  label?: string;
  /** The surface it belongs to. Defaults to `AGENTPAY_E2E_SURFACE`. */
  surface?: string | null;
  /** Strings written as `<redacted>` in the log and in pids.jsonl (a keyed RPC URL). */
  redact?: readonly string[];
  /** The signal that stops it gracefully: anvil takes SIGINT so its RPC cache flushes. */
  stopSignal?: NodeJS.Signals;
}

export interface ExitInfo {
  code: number | null;
  signal: NodeJS.Signals | null;
}

export interface KillResult {
  /** True when everything exited on the graceful signal, before the grace ran out. */
  graceful: boolean;
  /** Pids that needed SIGKILL. */
  killed: number[];
}

export interface Hidden {
  readonly pid: number;
  readonly label: string;
  readonly logPath: string;
  readonly child: ChildProcess;
  readonly stopSignal: NodeJS.Signals;
  /** Resolves once the process exited and its output is in the log. */
  readonly exited: Promise<ExitInfo>;
  /** The exit, once it happened. */
  exitInfo(): ExitInfo | null;
  /** The graceful signal to its group, then SIGKILL for whatever is left after `graceMs`. */
  stop(graceMs?: number): Promise<KillResult>;
}

export interface PidRecord {
  pid: number;
  label: string;
  surface: string | null;
  log: string;
  /** ms since epoch, taken just before the spawn. */
  startedAt: number;
  command: string;
}

const live = new Set<Hidden>();
let reaperInstalled = false;

/**
 * Spawn a child the e2e way: detached into its own process group, stdin ignored, stdout and
 * stderr appended to `<run>/<log>`, recorded in `<run>/pids.jsonl`. Nothing it prints reaches
 * the caller's terminal. A process that spawns one kills it on exit, signal or not.
 */
export function spawnHidden(
  cmd: string,
  args: readonly string[],
  opts: SpawnHiddenOptions,
): Hidden {
  installReaper();
  const logPath = join(opts.run, opts.log);
  const label = opts.label ?? cmd;
  const redact = (opts.redact ?? []).filter((s) => s.length > 0);
  const scrub = (text: string): string =>
    redact.reduce((acc, secret) => acc.replaceAll(secret, '<redacted>'), text);
  const command = scrub([cmd, ...args].join(' '));
  const startedAt = Date.now();
  appendFileSync(logPath, `[spawn ${new Date(startedAt).toISOString()}] ${label}: ${command}\n`);

  let child: ChildProcess;
  let logStream: WriteStream | null = null;
  if (redact.length) {
    child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env,
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out = createWriteStream(logPath, { flags: 'a' });
    logStream = out;
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      createInterface({ input: stream, crlfDelay: Number.POSITIVE_INFINITY }).on('line', (line) =>
        out.write(`${scrub(line)}\n`),
      );
    }
  } else {
    const fd = openSync(logPath, 'a');
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env,
        detached: true,
        stdio: ['ignore', fd, fd],
      });
    } finally {
      closeSync(fd);
    }
  }
  child.on('error', () => {}); // a spawn failure surfaces below as a missing pid

  const pid = child.pid;
  if (pid === undefined) {
    logStream?.end();
    appendFileSync(logPath, `[spawn failed] ${label}: no pid (is ${cmd} on PATH, is cwd real?)\n`);
    throw new Error(`could not spawn ${label}: ${cmd} did not start (see ${opts.log})`);
  }
  const record: PidRecord = {
    pid,
    label,
    surface: opts.surface === undefined ? currentSurface(opts.env ?? process.env) : opts.surface,
    log: opts.log,
    startedAt,
    command,
  };
  appendFileSync(join(opts.run, PIDS_FILE), `${JSON.stringify(record)}\n`);

  let info: ExitInfo | null = null;
  const exited = new Promise<ExitInfo>((resolve) => {
    child.once('close', (code, signal) => {
      live.delete(hidden);
      const tail = `[exit ${new Date().toISOString()}] ${label}: pid ${pid} code ${code} signal ${signal}\n`;
      // `exitInfo()` turns non-null only once the log is complete, so a reader quoting it sees the end
      const done = (): void => {
        info = { code, signal };
        resolve(info);
      };
      if (logStream) logStream.end(tail, done);
      else {
        appendFileSync(logPath, tail);
        done();
      }
    });
  });
  const stopSignal = opts.stopSignal ?? 'SIGTERM';
  const hidden: Hidden = {
    pid,
    label,
    logPath,
    child,
    stopSignal,
    exited,
    exitInfo: () => info,
    stop: (graceMs = 10_000) => killTree(hidden, { signal: stopSignal, graceMs }),
  };
  live.add(hidden);
  return hidden;
}

/** Every child this process spawned that has not exited yet. */
export function liveChildren(): Hidden[] {
  return [...live];
}

/** Stop every live child with its graceful signal, SIGKILL after `graceMs`. */
export async function reapAll(graceMs = 5_000): Promise<void> {
  await Promise.all([...live].map((h) => h.stop(graceMs)));
}

/**
 * Kill on the way out: an `exit` hook SIGKILLs every live group, and SIGINT, SIGTERM and SIGHUP
 * stop them gracefully first. A signal the process already listens for is left to its owner,
 * which then calls `reapAll()` itself.
 */
function installReaper(): void {
  if (reaperInstalled) return;
  reaperInstalled = true;
  process.on('exit', () => {
    for (const h of live) signalGroup(h.pid, 'SIGKILL');
  });
  const codes: Record<string, number> = { SIGHUP: 129, SIGINT: 130, SIGTERM: 143 };
  for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    if (process.listenerCount(sig) > 0) continue;
    process.once(sig, () => {
      void reapAll().finally(() => process.exit(codes[sig]));
    });
  }
}

export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** Seconds since the process started. */
  elapsedS: number;
  command: string;
}

/** The machine's process table: `ps -A -ww -o pid=,ppid=,pgid=,etime=,command=`. */
export function processTable(): ProcRow[] {
  const r = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,etime=,command='], {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  });
  if (r.status !== 0) throw new Error(`ps failed: ${r.stderr || r.error?.message}`);
  const rows: ProcRow[] = [];
  for (const line of r.stdout.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      pgid: Number(m[3]),
      elapsedS: parseElapsed(m[4] ?? ''),
      command: m[5] ?? '',
    });
  }
  return rows;
}

/** `ps` etime, `[[dd-]hh:]mm:ss`, in seconds. */
export function parseElapsed(etime: string): number {
  const [days, clock] = etime.includes('-') ? etime.split('-', 2) : ['0', etime];
  const parts = (clock ?? '').split(':').map(Number);
  while (parts.length < 3) parts.unshift(0);
  const [h = 0, m = 0, s = 0] = parts;
  return Number(days) * 86_400 + h * 3_600 + m * 60 + s;
}

/** `root`, its process group, and every descendant, from one table snapshot. */
export function treeOf(root: number, table: readonly ProcRow[]): ProcRow[] {
  const picked = new Map<number, ProcRow>();
  const queue = table.filter((r) => r.pid === root || r.pgid === root);
  while (queue.length) {
    const row = queue.shift() as ProcRow;
    if (picked.has(row.pid)) continue;
    picked.set(row.pid, row);
    for (const r of table) if (r.ppid === row.pid && !picked.has(r.pid)) queue.push(r);
  }
  return [...picked.values()];
}

export interface KillTreeOptions {
  /** The graceful signal, sent to the whole group. Default SIGTERM. */
  signal?: NodeJS.Signals;
  /** How long the tree gets to exit before SIGKILL. Default 10s. */
  graceMs?: number;
}

/**
 * Stop a process tree: snapshot the group and descendants, send the graceful signal to the
 * group, wait up to `graceMs`, then SIGKILL only snapshot members that are still running the
 * same command line (a recycled pid is never touched).
 */
export async function killTree(
  target: number | Hidden,
  opts: KillTreeOptions = {},
): Promise<KillResult> {
  const root = typeof target === 'number' ? target : target.pid;
  if (typeof target !== 'number' && target.exitInfo() && !groupAlive(root)) {
    return { graceful: true, killed: [] };
  }
  const snapshot = treeOf(root, processTable());
  if (!snapshot.length) return { graceful: true, killed: [] };
  if (!signalGroup(root, opts.signal ?? 'SIGTERM')) signalPid(root, opts.signal ?? 'SIGTERM');

  const deadline = Date.now() + (opts.graceMs ?? 10_000);
  const pending = (): ProcRow[] => snapshot.filter((r) => isAlive(r.pid));
  while (pending().length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));

  const left = pending();
  const killed: number[] = [];
  if (left.length) {
    const now = new Map(processTable().map((r) => [r.pid, r]));
    for (const row of left) {
      if (now.get(row.pid)?.command !== row.command) continue;
      if (signalPid(row.pid, 'SIGKILL')) killed.push(row.pid);
    }
  }
  if (typeof target !== 'number') {
    // its log is complete once `exited` settles; a grandchild holding the pipe cannot hang us
    await Promise.race([target.exited, new Promise((r) => setTimeout(r, 2_000))]);
  }
  return { graceful: killed.length === 0, killed };
}

/** Pids in pids.jsonl, oldest first. */
export function readPidRecords(run: string): PidRecord[] {
  const file = join(run, PIDS_FILE);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter((l) => l.trim())
    .map((l) => JSON.parse(l) as PidRecord);
}

export interface Survivor {
  pid: number;
  pgid: number;
  command: string;
  label: string;
  surface: string | null;
}

/**
 * Processes still running in a group an e2e spawn created (optionally only one surface's).
 * A process counts only when it started after its group's spawn, so a pid recycled by an
 * unrelated process older than the run is never listed.
 */
export function findSurvivors(
  run: string,
  filter: (rec: PidRecord) => boolean = () => true,
  table: readonly ProcRow[] = processTable(),
): Survivor[] {
  const nowMs = Date.now();
  const out: Survivor[] = [];
  for (const rec of readPidRecords(run).filter(filter)) {
    for (const row of table) {
      if (row.pgid !== rec.pid && row.pid !== rec.pid) continue;
      if (row.pid === process.pid) continue;
      if (nowMs - row.elapsedS * 1000 < rec.startedAt - 2_000) continue;
      if (!out.some((s) => s.pid === row.pid)) {
        out.push({
          pid: row.pid,
          pgid: row.pgid,
          command: row.command,
          label: rec.label,
          surface: rec.surface,
        });
      }
    }
  }
  return out;
}

/** SIGKILL each survivor still running the command it was found with. */
export function killSurvivors(survivors: readonly Survivor[]): number[] {
  if (!survivors.length) return [];
  const now = new Map(processTable().map((r) => [r.pid, r]));
  const killed: number[] = [];
  for (const s of survivors) {
    if (now.get(s.pid)?.command !== s.command) continue;
    if (signalPid(s.pid, 'SIGKILL')) killed.push(s.pid);
  }
  return killed;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function groupAlive(pgid: number): boolean {
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalGroup(pgid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(-pgid, signal);
    return true;
  } catch {
    return false;
  }
}

function signalPid(pid: number, signal: NodeJS.Signals): boolean {
  try {
    process.kill(pid, signal);
    return true;
  } catch {
    return false;
  }
}
