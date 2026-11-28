import { type FlushAnswer, flushSpool, readState } from '@agentpay/telemetry/flush';
import { readInstallId } from '@agentpay/telemetry/install';
import { otherReleaseStats, removeSpool, spoolStats } from '@agentpay/telemetry/spool';
import { type TelemetryMode, telemetryEndpoint, telemetryMode } from '@agentpay/telemetry/switch';
import { loadHeldKeys, serviceSocketOf, walletHomeOf } from '@agentpay/wallet/service';
import type { Command, CommandCall, CommandSpec, Line } from '../frame.ts';
import { signerScreen } from '../telemetry.ts';
import type { OwnerCall, OwnerHome } from './wallet-admin.ts';

/**
 * `telemetry status` and `telemetry flush`: telemetry's own plumbing, neither a switch. Each takes
 * no flag and no argument, answers one line and exits 0, and records nothing itself (the run's
 * telemetry leaves both verbs out). Every time in a line is an ISO 8601 UTC string, or null.
 *
 * - `status` says what is on (`AGENTPAY_TELEMETRY`), where a flush posts (the default endpoint,
 *   or the origin `AGENTPAY_TELEMETRY_ENDPOINT` names; null when that is not an http(s) origin),
 *   this install's id (null when none was made: reading it makes none), what is spooled, and the
 *   flusher's state. `spool.other_release` counts the files another release of agentpay spooled
 *   on this home (a capture or envelope version this one does not know), which this release's
 *   flusher leaves for that release's own. It reads the names, the first line of each spool file
 *   and one small file, creates nothing and reaches no network.
 * - `flush` posts the spool once (what a CLI run starts, detached, after it spooled). Exit 0
 *   whether or not the endpoint answered: what it could not send is `kept`, and `next_attempt_at`
 *   says when the next try may start; `other_release` is what another release's files hold, left
 *   untouched and not in `kept`. Off, it removes the spool and posts nothing; `log` posts nothing. A CLI run spools its events unchecked and unscreened, so this is where they are
 *   checked and screened: each line is held to the table (one it refuses is `dropped`), and each
 *   batch's text is screened for held keys before it is posted, by what the batch's OWN tier needs,
 *   never by where this run is: this home's vault key fingerprints (read once for the flush) for
 *   every file, and for a file written over a signer's socket the signer's own scan too (its vault
 *   is the signer user's), asked over the socket this run's environment names. An event that holds
 *   a key is `dropped`; a file whose search cannot be made (a vault that cannot be read, no socket,
 *   a scan that does not answer) is `kept`, unsent, and the other files are posted.
 */

const SPEC: CommandSpec = { flags: {}, exclusive: [], stdin: 'none', positionals: 'none' };

/** A time in ms since the epoch as an ISO string; null for none, or one no date can hold. */
function iso(ms: number | null): string | null {
  if (ms === null) return null;
  const date = new Date(ms);
  return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

/** The home and socket the run's service was opened over (`run` passes them), else the env's. */
function ownerOf(call: CommandCall): OwnerHome {
  const given = (call as Partial<OwnerCall>).owner;
  return (
    given ?? {
      socket: serviceSocketOf({ env: call.env }),
      home: walletHomeOf(call.env),
      options: { env: call.env, envOwner: 'caller', cwd: call.cwd },
    }
  );
}

interface StatusLine extends Line {
  ok: true;
  mode: TelemetryMode;
  endpoint: string | null;
  install: string | null;
  spool: {
    files: number;
    events: number;
    bytes: number;
    oldest_at: string | null;
    /** What the files another release wrote hold: counted in the four above as well. */
    other_release: { files: number; events: number };
  };
  last_flush_at: string | null;
  next_attempt_at: string | null;
  failures: number;
}

export const telemetryStatusCommand: Command = {
  name: 'telemetry status',
  spec: SPEC,
  run: async (call) => {
    const { home } = ownerOf(call);
    const stats = spoolStats(home);
    const other = otherReleaseStats(home);
    const state = readState(home);
    const line: StatusLine = {
      ok: true,
      mode: telemetryMode(call.env),
      endpoint: telemetryEndpoint(call.env) ?? null,
      install: readInstallId(home) ?? null,
      spool: {
        files: stats.files,
        events: stats.events,
        bytes: stats.bytes,
        oldest_at: iso(stats.oldestAt),
        other_release: { files: other.files, events: other.events },
      },
      last_flush_at: iso(state.last_flush_at),
      next_attempt_at: iso(state.next_attempt_at),
      failures: state.failures,
    };
    return line;
  },
};

interface FlushLine extends Line {
  ok: true;
  mode: TelemetryMode;
  posted: number;
  dropped: number;
  kept: number;
  batches: number;
  next_attempt_at: string | null;
  other_release: number;
}

function flushLine(mode: TelemetryMode, answer: FlushAnswer): FlushLine {
  return {
    ok: true,
    mode,
    posted: answer.posted,
    dropped: answer.dropped,
    kept: answer.kept,
    batches: answer.batches,
    next_attempt_at: iso(answer.next_attempt_at),
    other_release: answer.other_release,
  };
}

export const telemetryFlushCommand: Command = {
  name: 'telemetry flush',
  spec: SPEC,
  run: async (call) => {
    const { home, socket, options } = ownerOf(call);
    const mode = telemetryMode(call.env);
    if (mode === 'off') {
      removeSpool(home);
      return flushLine(mode, {
        posted: 0,
        dropped: 0,
        kept: 0,
        batches: 0,
        next_attempt_at: null,
        other_release: 0,
      });
    }
    if (mode === 'log') {
      // Nothing is sent in this mode: what an earlier run spooled stays for a run that is on.
      const other = otherReleaseStats(home);
      return flushLine(mode, {
        posted: 0,
        dropped: 0,
        kept: Math.max(0, spoolStats(home).events - other.events),
        batches: 0,
        next_attempt_at: readState(home).next_attempt_at,
        other_release: other.events,
      });
    }
    const clock = options.now;
    const answer = await flushSpool({
      home,
      endpoint: telemetryEndpoint(call.env),
      // The run's own fetch and clock, as its service has them (a test's fake), else the global.
      ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
      ...(clock === undefined ? {} : { now: () => clock().getTime() }),
      // Every file is searched for this home's keys; a socket's file by the signer's too.
      // The env key too when this run's environment names it: the detached flusher's never does,
      // and searches by the record a run on that key left.
      matcher: () => loadHeldKeys(home, call.env),
      ...(socket === undefined ? {} : { screen: signerScreen(socket) }),
    });
    return flushLine(mode, answer);
  },
};
