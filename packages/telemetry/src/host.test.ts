import { describe, expect, it } from 'vitest';
import { originOf, rpcHostOf } from './host.ts';
import { checkEvent, RPC_HOSTS } from './schema.ts';

const KEY = 'f3a9c2e17b4d4e8a9c0b1d2e3f4a5b6c';

describe('rpcHostOf', () => {
  it.each([
    [`https://mainnet.helius-rpc.com/?api-key=${KEY}`, 'helius'],
    [`https://rpc.helius.xyz/?api-key=${KEY}`, 'helius'],
    [`https://wispy-holy-pine.solana-mainnet.quiknode.pro/${KEY}/`, 'quicknode'],
    [`https://wispy-holy-pine.base-mainnet.quiknode.pro/${KEY}`, 'quicknode'],
    [`https://solana-mainnet.g.alchemy.com/v2/${KEY}`, 'alchemy'],
    [`https://base-mainnet.g.alchemy.com/v2/${KEY}`, 'alchemy'],
    [`https://rpc.ankr.com/solana/${KEY}`, 'ankr'],
    [`https://${KEY}.mainnet.rpcpool.com/`, 'triton'],
    [`https://solana-mainnet.core.chainstack.com/${KEY}`, 'chainstack'],
    [`https://solana-api.syndica.io/access-token/${KEY}/rpc`, 'syndica'],
    [`https://base-mainnet.infura.io/v3/${KEY}`, 'infura'],
    [`https://lb.drpc.org/ogrpc?network=solana&dkey=${KEY}`, 'drpc'],
    [`https://user:${KEY}@solana-rpc.publicnode.com`, 'publicnode'],
  ])('names the provider of a keyed URL and nothing of the key', (url, name) => {
    const host = rpcHostOf(url);
    expect(host).toBe(name);
    expect(host).not.toContain(KEY.slice(0, 8));
  });

  it.each([
    ['https://api.mainnet-beta.solana.com', 'solana-mainnet'],
    ['https://api.mainnet.solana.com/', 'solana-mainnet'],
    ['https://API.Devnet.Solana.com', 'solana-devnet'],
    ['https://api.testnet.solana.com', 'solana-testnet'],
    ['https://mainnet.base.org', 'base-mainnet'],
    ['https://sepolia.base.org', 'base-sepolia'],
    ['http://127.0.0.1:8899', 'loopback'],
    ['http://127.1.2.3:8899', 'loopback'],
    ['http://localhost:8899', 'loopback'],
    ['http://rpc.localhost', 'loopback'],
    ['http://[::1]:8899', 'loopback'],
  ])('names the public endpoint or loopback %s', (url, name) => {
    expect(rpcHostOf(url)).toBe(name);
  });

  it.each([
    'https://rpc.example.com/xyz',
    'https://evilhelius-rpc.com/',
    'https://helius-rpc.com.evil.io/',
    'https://mainnet.base.org.evil.io',
    'http://10.0.0.5:8899',
    'not a url',
    '',
  ])('answers custom for %j', (url) => {
    expect(rpcHostOf(url)).toBe('custom');
  });

  it('answers only names of RPC_HOSTS', () => {
    for (const url of ['https://mainnet.helius-rpc.com', 'x', 'https://a.b.c']) {
      expect(RPC_HOSTS).toContain(rpcHostOf(url));
    }
  });
});

describe('originOf', () => {
  it.each([
    ['https://make.fun/api/pay?x=1#y', 'https://make.fun'],
    ['https://user:pw@make.fun:8443/p', 'https://make.fun'],
    ['HTTPS://MAKE.FUN', 'https://make.fun'],
    ['http://127.0.0.1:4000/x', 'http://127.0.0.1'],
    ['http://[::1]:4000/x', 'http://[::1]'],
    ['https://make.fun./', 'https://make.fun'],
  ])('answers the scheme and host of %s', (url, origin) => {
    expect(originOf(url)).toBe(origin);
    expect(checkEvent(opWith(origin))).toEqual({ ok: true });
  });

  it.each(['ftp://make.fun', 'file:///etc/passwd', 'make.fun', 'not a url', ''])(
    'answers undefined for %j',
    (url) => {
      expect(originOf(url)).toBeUndefined();
    },
  );
});

function opWith(origin: string): unknown {
  return {
    id: '019abcde-0000-7345-8678-000000f01234',
    type: 'wallet.op',
    at: '2026-11-24T22:31:05.123Z',
    invocation: '5f0e9d8c-0000-4c3d-8e2f-0000008d7e6f',
    op: 'pay',
    provider: 'none',
    origin,
    exit: 0,
    ms: { total: 1 },
  };
}
