import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { join } from 'node:path';

/**
 * Appended by the net tripwire: one line the first time a process contacts an origin, and one
 * for every refused request.
 */
export const NET_LOG = 'net.jsonl';
/** The fold of net.jsonl: what the summary and the metric surface read. */
export const NET_FILE = 'net.json';
/** The `phases` key of a row no surface labelled. */
export const NO_PHASE = '(none)';

export interface NetEntry {
  at: string;
  pid: number;
  surface: string | null;
  /** `scheme://host:port`, never the path: a keyed URL never reaches a log. */
  origin: string;
  host: string;
  allowed: boolean;
}

export interface NetPhase {
  hosts: string[];
  origins: string[];
}

export interface NetSummary {
  /** Every host any e2e process contacted, sorted: install phases included. */
  hosts: string[];
  /** Every `scheme://host:port` contacted, sorted. */
  origins: string[];
  /** Hosts every phase but an install one contacted, sorted: loopback only, or the run fails. */
  runtimeHosts: string[];
  /** The same, by the surface or phase label that contacted them (`consumer:install`). */
  phases: Record<string, NetPhase>;
  /** Requests the tripwire refused: a non-loopback host, which is a failure of the run. */
  refused: { at: string; pid: number; surface: string | null; origin: string }[];
}

/** `localhost`, `127.0.0.0/8` and `::1`: the only hosts an actor may reach. */
export function isLoopbackHost(host: string): boolean {
  const bare = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (bare === 'localhost' || bare.endsWith('.localhost')) return true;
  if (isIP(bare) === 4) return bare.startsWith('127.');
  if (isIP(bare) === 6) return bare === '::1' || /^::ffff:127\./.test(bare);
  return false;
}

/**
 * A phase that installs packages (`consumer:install`): the one kind allowed to reach a registry,
 * so its hosts stay out of `runtimeHosts`.
 */
export function isInstallPhase(phase: string): boolean {
  return phase.endsWith(':install');
}

/** Each non-loopback host in `runtimeHosts`, with the phases that contacted it. */
export function offLoopback(summary: NetSummary): { host: string; phases: string[] }[] {
  return summary.runtimeHosts
    .filter((host) => !isLoopbackHost(host))
    .map((host) => ({
      host,
      phases: Object.keys(summary.phases)
        .filter((p) => !isInstallPhase(p) && summary.phases[p]?.hosts.includes(host))
        .sort(),
    }));
}

export function appendNet(run: string, entry: NetEntry): void {
  appendFileSync(join(run, NET_LOG), `${JSON.stringify(entry)}\n`);
}

/** Fold `<run>/net.jsonl` into a summary (empty when nothing was recorded). */
export function readNet(run: string): NetSummary {
  const file = join(run, NET_LOG);
  const summary: NetSummary = { hosts: [], origins: [], runtimeHosts: [], phases: {}, refused: [] };
  if (!existsSync(file)) return summary;
  const hosts = new Set<string>();
  const origins = new Set<string>();
  const phases = new Map<string, { hosts: Set<string>; origins: Set<string> }>();
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim()) continue;
    let e: NetEntry;
    try {
      e = JSON.parse(line) as NetEntry;
    } catch {
      continue; // a line torn by a concurrent append is retried by the next fold
    }
    hosts.add(e.host);
    origins.add(e.origin);
    const label = e.surface ?? NO_PHASE;
    let phase = phases.get(label);
    if (!phase) {
      phase = { hosts: new Set(), origins: new Set() };
      phases.set(label, phase);
    }
    phase.hosts.add(e.host);
    phase.origins.add(e.origin);
    if (!e.allowed)
      summary.refused.push({ at: e.at, pid: e.pid, surface: e.surface, origin: e.origin });
  }
  summary.hosts = [...hosts].sort();
  summary.origins = [...origins].sort();
  const runtime = new Set<string>();
  for (const [label, phase] of [...phases].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
    summary.phases[label] = { hosts: [...phase.hosts].sort(), origins: [...phase.origins].sort() };
    if (!isInstallPhase(label)) for (const host of phase.hosts) runtime.add(host);
  }
  summary.runtimeHosts = [...runtime].sort();
  return summary;
}

/** Fold net.jsonl and write `<run>/net.json` atomically. */
export function writeNet(run: string): NetSummary {
  const summary = readNet(run);
  const file = join(run, NET_FILE);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(summary, null, 2)}\n`);
  renameSync(tmp, file);
  return summary;
}
