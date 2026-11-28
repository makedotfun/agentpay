/**
 * Test builders, published as `@agentpay/solana/fixtures` so the wallet, CLI, MCP and e2e steps
 * share them. Every wire is compiled by kit 8.5.0 from keys made fresh on each call; no secret is
 * stored here or anywhere a fixture reaches.
 */

export * from './fixtures/keys.ts';
export * from './fixtures/proxy-cases.ts';
export * from './fixtures/reader.ts';
export * from './fixtures/x402.ts';
