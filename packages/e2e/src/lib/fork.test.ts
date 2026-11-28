import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ADDR, CODEHASH, FORK_BLOCK, PROXY_IMPL } from '@agentpay/core';
import { keccak256, numberToHex, pad } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  anvilArgs,
  anvilMissingReason,
  checkChainId,
  checkCodehash,
  checkHead,
  checkProxy,
  forkCachePath,
  forkCacheWarm,
  forkClient,
  forkSkipReason,
  forkUpstream,
  forkViolations,
  redactUrl,
  upstreamProblem,
} from './fork.ts';

/** A JSON-RPC stand-in for anvil whose answers each test sets. */
const rpc = {
  chainId: '0x2105',
  block: numberToHex(FORK_BLOCK),
  code: new Map<string, string>(),
  storage: new Map<string, string>(),
  status: 200,
};
let server: Server;
let url: string;
let dir: string;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), 'e2e-fork-'));
  server = createServer((req, res) => {
    let body = '';
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      if (rpc.status !== 200) {
        res.writeHead(rpc.status).end();
        return;
      }
      // viem leaves `params` out when there are none
      const {
        id,
        method,
        params = [],
      } = JSON.parse(body) as { id: number; method: string; params?: string[] };
      const [a = '', b = ''] = params.map((p) => String(p).toLowerCase());
      const result =
        method === 'eth_chainId'
          ? rpc.chainId
          : method === 'eth_blockNumber'
            ? rpc.block
            : method === 'eth_getCode'
              ? (rpc.code.get(a) ?? '0x')
              : method === 'eth_getStorageAt'
                ? (rpc.storage.get(`${a}:${b}`) ?? pad('0x0'))
                : null;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });
  });
  const port = await new Promise<number>((r) =>
    server.listen(0, '127.0.0.1', () => r((server.address() as AddressInfo).port)),
  );
  url = `http://127.0.0.1:${port}`;
});
afterAll(async () => {
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
  rmSync(dir, { recursive: true, force: true });
});

/** A PATH holding only a fake `anvil` that prints `version`. */
function fakeAnvil(version: string): string {
  const bin = join(dir, `bin-${version}`);
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'anvil'), `#!/bin/sh\necho "anvil Version: ${version}"\n`);
  chmodSync(join(bin, 'anvil'), 0o755);
  return bin;
}

describe('the anvil recipe', () => {
  it('forks Base at FORK_BLOCK on loopback, niced, with the chain named up front', () => {
    expect(anvilArgs('https://mainnet.base.org', 8545)).toEqual([
      '-n',
      '15',
      'anvil',
      '--fork-url',
      'https://mainnet.base.org',
      '--fork-block-number',
      '53746400',
      '--chain-id',
      '8453',
      '--fork-chain-id',
      '8453',
      '--port',
      '8545',
      '--host',
      '127.0.0.1',
    ]);
  });

  it('takes the upstream from AGENTPAY_FORK_RPC and never prints its key', () => {
    expect(forkUpstream({})).toBe('https://mainnet.base.org');
    expect(forkUpstream({ AGENTPAY_FORK_RPC: 'https://x.example/v2/k' })).toBe(
      'https://x.example/v2/k',
    );
    expect(redactUrl('https://mainnet.base.org')).toBe('https://mainnet.base.org');
    expect(redactUrl('https://base-mainnet.g.alchemy.com/v2/SECRET')).toBe(
      'https://base-mainnet.g.alchemy.com/<redacted>',
    );
    expect(redactUrl('https://rpc.example/?key=SECRET')).toBe('https://rpc.example/<redacted>');
    expect(redactUrl('not a url')).toBe('<unparseable fork RPC url>');
  });

  it('names a missing or mismatched anvil', () => {
    expect(anvilMissingReason({ PATH: join(dir, 'empty') })).toBe('anvil 1.7.1 not on PATH');
    expect(anvilMissingReason({ PATH: fakeAnvil('1.5.0') })).toBe(
      'anvil 1.7.1 not on PATH (found 1.5.0: foundryup -i 1.7.1)',
    );
    expect(anvilMissingReason({ PATH: fakeAnvil('1.7.1') })).toBeNull();
  });

  it('knows a warm RPC cache from a cold one', () => {
    const home = join(dir, 'home');
    expect(forkCachePath(home)).toBe(join(home, '.foundry/cache/rpc/base/53746400'));
    expect(forkCacheWarm(home)).toBe(false);
    mkdirSync(forkCachePath(home), { recursive: true });
    expect(forkCacheWarm(home)).toBe(false);
    writeFileSync(join(forkCachePath(home), 'storage.json'), '{}');
    expect(forkCacheWarm(home)).toBe(true);
  });
});

describe('skip reasons', () => {
  it('reports an upstream that does not answer JSON-RPC', async () => {
    expect(await upstreamProblem(url)).toBeNull();
    rpc.status = 503;
    try {
      expect(await upstreamProblem(url)).toBe('HTTP 503');
    } finally {
      rpc.status = 200;
    }
  });

  it('skips on a missing anvil, and on an unreachable upstream, naming the cache state', async () => {
    const closed = 'http://127.0.0.1:9/v2/SECRET';
    const cold = join(dir, 'cold-home');
    const warm = join(dir, 'home'); // warmed by the cache test above
    mkdirSync(join(warm, '.foundry/cache/rpc/base/53746400'), { recursive: true });
    writeFileSync(join(warm, '.foundry/cache/rpc/base/53746400/storage.json'), '{}');
    const anvil = fakeAnvil('1.7.1');
    expect(await forkSkipReason({ PATH: join(dir, 'empty') })).toBe('anvil 1.7.1 not on PATH');
    expect(await forkSkipReason({ PATH: anvil, HOME: cold, AGENTPAY_FORK_RPC: closed })).toBe(
      'fork upstream unreachable and cache cold: http://127.0.0.1:9/<redacted>',
    );
    expect(await forkSkipReason({ PATH: anvil, HOME: warm, AGENTPAY_FORK_RPC: closed })).toMatch(
      /^fork upstream unreachable: http:\/\/127\.0\.0\.1:9\/<redacted> \(anvil fetches the fork block/,
    );
    expect(await forkSkipReason({ PATH: anvil, HOME: cold, AGENTPAY_FORK_RPC: url })).toBeNull();
  });
});

describe('the readiness contract', () => {
  it('checks chain id and head block', async () => {
    const client = forkClient(url);
    expect(await checkChainId(client)).toBeNull();
    expect(await checkHead(client)).toBeNull();
    rpc.chainId = '0x1';
    rpc.block = numberToHex(FORK_BLOCK + 2n);
    try {
      expect(await checkChainId(forkClient(url))).toBe('eth_chainId is 1 (want 8453)');
      expect(await checkHead(forkClient(url))).toBe('head block is 53746402 (want 53746400)');
    } finally {
      rpc.chainId = '0x2105';
      rpc.block = numberToHex(FORK_BLOCK);
    }
  });

  it('names the contract whose code hash drifted', async () => {
    const client = forkClient(url);
    rpc.code.set(ADDR.USDC.toLowerCase(), '0x6001');
    expect(await checkCodehash(client, 'USDC')).toBe(
      `CODEHASH drift: USDC ${ADDR.USDC} hashes ${keccak256('0x6001')} (pinned ${CODEHASH.USDC})`,
    );
    expect(await checkCodehash(client, 'WETH')).toBe(
      `CODEHASH drift: WETH ${ADDR.WETH} has no code (pinned ${CODEHASH.WETH})`,
    );
  });

  it('follows a proxy slot to its implementation and checks both', async () => {
    const client = forkClient(url);
    const pin = PROXY_IMPL.USDC;
    if (!pin) throw new Error('USDC has a PROXY_IMPL pin');
    const key = `${ADDR.USDC.toLowerCase()}:${pin.slot}`;
    rpc.storage.set(key, pad('0xdead'));
    expect(await checkProxy(client, 'USDC')).toMatch(
      /^PROXY_IMPL drift: USDC slot 0x7050.* holds 0x0+dead/,
    );
    rpc.storage.set(key, pad(pin.implementation.toLowerCase() as `0x${string}`));
    expect(await checkProxy(client, 'USDC')).toBe(
      `PROXY_IMPL drift: USDC implementation ${pin.implementation} hashes ${keccak256('0x')} (pinned ${pin.codehash})`,
    );
    expect(await checkProxy(client, 'WETH')).toBeNull(); // not a proxy: nothing to check
  });

  it('lists every violation at once', async () => {
    const problems = await forkViolations(forkClient(url));
    expect(problems.filter((p) => p.startsWith('CODEHASH drift'))).toHaveLength(
      Object.keys(ADDR).length,
    );
    expect(problems.filter((p) => p.startsWith('PROXY_IMPL drift'))).toHaveLength(
      Object.keys(PROXY_IMPL).length,
    );
    expect(problems.some((p) => p.startsWith('eth_chainId') || p.startsWith('head block'))).toBe(
      false,
    );
  });
});
