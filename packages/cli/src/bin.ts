#!/usr/bin/env node
import { run, VERSION } from './cli.ts';
import type { CliTelemetry } from './frame.ts';
import { cliTelemetry, endOnSignal } from './telemetry.ts';

/**
 * The `agentpay` bin (`packages/cli/dist/bin.js`, run as `node <path>/bin.js <verb> ...` from any
 * directory): the process's own argv, stdin, stdout, stderr, environment and working directory to
 * `run`, then exit with its code once the one stdout line and every note on standard error are
 * flushed. On a pipe (asynchronous on macOS) a write `process.exit` overtakes is lost, so each
 * write is awaited, whether it lands or the reader has gone.
 *
 * The run's telemetry (`cliTelemetry`) is made here and only here: `run` records `cli.verb` and
 * writes the spool after the stdout line, before it returns, so nothing more is awaited before
 * the exit. A `log` payload is a note on standard error, flushed with the rest; over a signer's
 * socket `log` first waits for the signer's scan of each event (a few seconds at most), inside
 * `run`, since nothing unscreened may be printed. A run whose telemetry writes the spool listens
 * for SIGTERM, SIGINT and SIGHUP from the start (`endOnSignal`): one that comes before the line has
 * the run's record written, then the process dies by that same signal. They are registered through
 * the wallet's `listenForSignal`, like every signal listener of the process, so around a wait that
 * blocks the thread on another process, where no listener could run, the wallet's `waitOutside`
 * takes every one of them off: a signal there ends the run at once, as with no telemetry, and
 * leaves no record.
 */

/** Resolves once `text` is handed to the OS or the stream has failed: never rejects, never hangs on an error. */
function written(stream: NodeJS.WriteStream, text: string): Promise<void> {
  return new Promise<void>((resolve) => {
    stream.write(text, () => resolve());
  });
}

const notes: Promise<void>[] = [];
const stderr = (text: string): void => {
  notes.push(written(process.stderr, text));
};
let telemetry: CliTelemetry | undefined;
try {
  telemetry = cliTelemetry({
    env: process.env,
    entry: process.argv[1],
    execPath: process.execPath,
    execArgv: process.execArgv,
    version: VERSION,
    stderr,
  });
} catch {
  // Telemetry never reaches the verb: the run goes on without it.
  telemetry = undefined;
}
try {
  // A run that SIGTERM, SIGINT or SIGHUP ends before its line still leaves its record, then dies
  // by that signal: until one comes, the listeners do nothing. Inside a blocking wait the wallet
  // takes them off, so the signal still ends the run there.
  endOnSignal(telemetry);
} catch {
  // Then a signal ends the run as it would with no telemetry.
}
const code = await run(process.argv.slice(2), {
  stdin: process.stdin,
  stdout: (text) => written(process.stdout, text),
  stderr,
  env: process.env,
  cwd: process.cwd(),
  ...(telemetry === undefined ? {} : { telemetry }),
});
await Promise.all(notes);
process.exit(code);
