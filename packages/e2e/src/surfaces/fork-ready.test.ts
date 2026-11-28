// The `fork-ready` surface: anvil forks Base at FORK_BLOCK on a free loopback port, and the fork
// answers the readiness contract through its front door (JSON-RPC): chain id, head block, every
// CODEHASH and PROXY_IMPL pin, and a live getChannelId that equals core's channelIdOf. Skips
// with the reason when anvil 1.7.1 is missing, or the upstream is unreachable on a cold cache.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  ADDR,
  type AddrName,
  CHANNEL_CONFIG_TYPES,
  CHANNEL_DEFAULTS,
  type ChannelConfig,
  channelIdOf,
  FORK_BLOCK,
  PROXY_IMPL,
  ZERO_ADDRESS,
} from '@agentpay/core';
import { encodeAbiParameters, type Hex, keccak256, parseAbi } from 'viem';
import {
  checkChainId,
  checkCodehash,
  checkHead,
  checkProxy,
  type Fork,
  forkOrSkip,
} from '../lib/fork.ts';
import { readOrigin } from '../lib/origin.ts';
import { runDir } from '../lib/run-dir.ts';

const run = runDir();

// The config core's ids.test.ts pinned with `cast call` at FORK_BLOCK; here the call is live.
const CONFIG: ChannelConfig = {
  payer: '0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf',
  payerAuthorizer: ZERO_ADDRESS,
  receiver: '0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266',
  receiverAuthorizer: '0x70997970C51812Dc3A010c7D01B50E20D17Dc79C',
  token: ADDR.USDC,
  withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
  salt: '0x0000000000000000000000000000000000000000000000000000000000000001',
};
const BATCH_SETTLEMENT_ABI = parseAbi([
  'struct ChannelConfig { address payer; address payerAuthorizer; address receiver; address receiverAuthorizer; address token; uint40 withdrawDelay; bytes32 salt; }',
  'function getChannelId(ChannelConfig config) view returns (bytes32)',
]);

/** A check passes when it names no problem; a problem becomes the assertion message. */
async function holds(problem: Promise<string | null>): Promise<void> {
  const found = await problem;
  if (found) assert.fail(found);
}

let fork: Fork | null = null;
let launchError: unknown = null;
try {
  fork = await forkOrSkip({ run, checkContract: false });
} catch (err) {
  launchError = err;
}

if (launchError) {
  // `#` would come out TAP-escaped in the name the orchestrator quotes
  const message = (
    launchError instanceof Error ? launchError.message : String(launchError)
  ).replaceAll('#', '');
  test(`fork launch: ${message}`, () => {
    throw launchError;
  });
} else if (fork) {
  const f = fork;
  const record: { rpcUrl: string; port: number; upstream: string; channelId?: Hex } = {
    rpcUrl: f.rpcUrl,
    port: f.port,
    upstream: f.upstream,
  };
  after(async () => {
    writeFileSync(join(run, 'fork.json'), `${JSON.stringify(record, null, 2)}\n`);
    await f.stop();
  });

  test('origin.json records the fork on 127.0.0.1', () => {
    const origin = readOrigin(run);
    assert.equal(origin?.origin, f.rpcUrl);
    assert.equal(origin?.processes.fork?.pid, f.pid);
    assert.match(f.rpcUrl, /^http:\/\/127\.0\.0\.1:\d+$/);
  });

  test('eth_chainId is 8453 (Base)', () => holds(checkChainId(f.client)));

  test(`head block is FORK_BLOCK ${FORK_BLOCK}`, () => holds(checkHead(f.client)));

  for (const name of Object.keys(ADDR) as AddrName[]) {
    test(`CODEHASH ${name} matches keccak256(eth_getCode) at FORK_BLOCK`, () =>
      holds(checkCodehash(f.client, name)));
  }

  for (const name of Object.keys(PROXY_IMPL) as AddrName[]) {
    test(`PROXY_IMPL ${name}: slot points at the pinned implementation, whose code hash matches`, () =>
      holds(checkProxy(f.client, name)));
  }

  test('getChannelId(config) on the fork equals channelIdOf(config), not keccak256(abi.encode(config))', async () => {
    const live = await f.client.readContract({
      address: ADDR.X402_BATCH_SETTLEMENT,
      abi: BATCH_SETTLEMENT_ABI,
      functionName: 'getChannelId',
      args: [CONFIG],
      blockNumber: FORK_BLOCK,
    });
    record.channelId = live;
    assert.equal(live, channelIdOf(CONFIG));
    const abiEncoded = keccak256(
      encodeAbiParameters(
        [{ type: 'tuple', components: CHANNEL_CONFIG_TYPES.ChannelConfig }],
        [CONFIG],
      ),
    );
    assert.notEqual(live, abiEncoded);
  });
}
