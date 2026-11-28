export const PACKAGE_NAME = '@agentpay/mcp';

export {
  ConfigError,
  ENV,
  type Env,
  loadPrivateKey,
  loadRpcUrl,
  USDC_PATTERN,
  usdcUnits,
} from './config.ts';
export {
  lookupUrlOf,
  REGISTRY_ORIGIN,
  registerWallet,
  WALLET_REGISTRATION,
  type WalletRegistrationRequest,
} from './registry.ts';
export {
  type AgentpayMcpOptions,
  createAgentpayMcpServer,
  errorBody,
  SERVER_INFO,
  TOOL_NAMES,
} from './server.ts';
export {
  contractAnswer,
  registerSolanaTools,
  type SolanaToolsContext,
} from './solana-tools.ts';
export {
  createTelemetry,
  STOP_SIGNALS,
  type StoppingProcess,
  stopWith,
  Telemetry,
  type TelemetryOptions,
  type TelemetrySetup,
} from './telemetry.ts';
