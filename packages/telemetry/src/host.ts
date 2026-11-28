/**
 * What of a URL may be recorded: an RPC endpoint's provider by name, a payee's scheme and host.
 * Neither answer ever holds a port, a path, a query or a user part, where keys sit.
 */
import type { RpcHost } from './schema.ts';

/** Hosts answered by name exactly. */
const EXACT: ReadonlyMap<string, RpcHost> = new Map<string, RpcHost>([
  ['api.mainnet-beta.solana.com', 'solana-mainnet'],
  ['api.mainnet.solana.com', 'solana-mainnet'],
  ['api.devnet.solana.com', 'solana-devnet'],
  ['api.testnet.solana.com', 'solana-testnet'],
  ['mainnet.base.org', 'base-mainnet'],
  ['sepolia.base.org', 'base-sepolia'],
]);

/** Providers by registrable domain: the host itself or any name under it (keys sit in subdomains). */
const DOMAINS: readonly (readonly [string, RpcHost])[] = [
  ['alchemy.com', 'alchemy'],
  ['alchemyapi.io', 'alchemy'],
  ['ankr.com', 'ankr'],
  ['blastapi.io', 'blast'],
  ['chainstack.com', 'chainstack'],
  ['p2pify.com', 'chainstack'],
  ['drpc.org', 'drpc'],
  ['extrnode.com', 'extrnode'],
  ['getblock.io', 'getblock'],
  ['helius-rpc.com', 'helius'],
  ['helius.xyz', 'helius'],
  ['infura.io', 'infura'],
  ['llamarpc.com', 'llamarpc'],
  ['publicnode.com', 'publicnode'],
  ['quiknode.pro', 'quicknode'],
  ['quicknode.pro', 'quicknode'],
  ['shyft.to', 'shyft'],
  ['syndica.io', 'syndica'],
  ['rpcpool.com', 'triton'],
  ['triton.one', 'triton'],
];

function hostnameOf(url: string): { protocol: string; hostname: string } | undefined {
  try {
    const parsed = new URL(url);
    return { protocol: parsed.protocol, hostname: parsed.hostname.toLowerCase() };
  } catch {
    return undefined;
  }
}

function isLoopback(hostname: string): boolean {
  return (
    hostname === 'localhost' ||
    hostname.endsWith('.localhost') ||
    /^127(?:\.\d{1,3}){3}$/.test(hostname) ||
    hostname === '[::1]' ||
    hostname === '[::ffff:7f00:1]'
  );
}

/** An RPC URL's provider, by name: a public endpoint, a known provider, `loopback`, else `custom`. */
export function rpcHostOf(url: string): RpcHost {
  const host = hostnameOf(url)?.hostname.replace(/\.$/, '');
  if (host === undefined || host === '') return 'custom';
  const exact = EXACT.get(host);
  if (exact !== undefined) return exact;
  if (isLoopback(host)) return 'loopback';
  for (const [domain, name] of DOMAINS) {
    if (host === domain || host.endsWith(`.${domain}`)) return name;
  }
  return 'custom';
}

/** `scheme://host` of an http(s) URL (no port, path, query or user part), else undefined. */
export function originOf(url: string): string | undefined {
  const parsed = hostnameOf(url);
  if (parsed === undefined || !/^https?:$/.test(parsed.protocol)) return undefined;
  const host = parsed.hostname.replace(/\.$/, '');
  if (host === '') return undefined;
  return `${parsed.protocol}//${host}`;
}
