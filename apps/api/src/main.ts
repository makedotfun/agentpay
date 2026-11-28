// The api process: `node apps/api/dist/main.js`, configured by env (config.ts). SIGTERM (docker
// stop) and SIGINT drain in-flight requests, stop the channel manager and close sqlite, then exit 0.
// Once listening, it checks the telemetry tables once and logs one `telemetry storage:` line;
// whatever that says, the api keeps serving.
import { telemetryStorageLogOf } from './clickhouse.ts';
import { readApiConfig } from './config.ts';
import { type RunningApi, startApi } from './routes.ts';

const TAG = '[@agentpay/api]';

let api: RunningApi;
try {
  api = await startApi(readApiConfig(process.env));
} catch (error) {
  // An AgentpayError's message leads with its code (FORK_L1_PRICING ...); a ZodError names the
  // inconsistent config (relay mode without a fee, a fee without relay mode).
  console.error(`${TAG} refusing to boot: ${error instanceof Error ? error.message : error}`);
  process.exit(1);
}
console.log(`${TAG} listening on ${api.url} (${api.served.relayer.executor} relays)`);

let stopping = false;
const stop = (signal: NodeJS.Signals): void => {
  if (stopping) return;
  stopping = true;
  console.log(`${TAG} ${signal}: draining`);
  api.close().then(
    () => {
      console.log(`${TAG} closed`);
      process.exit(0);
    },
    (error: unknown) => {
      console.error(`${TAG} close failed:`, error);
      process.exit(1);
    },
  );
};
process.on('SIGTERM', stop);
process.on('SIGINT', stop);

// After the signal handlers: a ClickHouse slow to answer never holds a stop. The check never rejects.
void api.telemetryStorage().then((storage) => {
  const line = `${TAG} telemetry storage: ${telemetryStorageLogOf(storage)}`;
  if (storage.state === 'ok' || storage.state === 'unset') console.log(line);
  else console.error(line);
});
