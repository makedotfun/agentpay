import { BlockList, isIP } from 'node:net';

// Loopback and private (express's 'loopback, uniquelocal'). A reverse proxy in front of a
// container reaches it through a port Docker publishes on 127.0.0.1, so the peer the app sees is
// the compose network's bridge gateway (a 172.x address), not loopback.
const PROXY_PEERS = new BlockList();
PROXY_PEERS.addSubnet('127.0.0.0', 8);
PROXY_PEERS.addSubnet('10.0.0.0', 8);
PROXY_PEERS.addSubnet('172.16.0.0', 12);
PROXY_PEERS.addSubnet('192.168.0.0', 16);
PROXY_PEERS.addAddress('::1', 'ipv6');
PROXY_PEERS.addSubnet('fc00::', 7, 'ipv6');

/**
 * express's `trust proxy` for an app behind one reverse proxy: one hop, and only from a loopback
 * or private peer (`app.set('trust proxy', trustOneProxyHop)`). req.ip, the key of the per-IP
 * rate limit, is then the address the proxy put rightmost in X-Forwarded-For (nginx:
 * `$proxy_add_x_forwarded_for`, or `$remote_addr` alone), never one a client wrote left of it,
 * and the header from a public peer is ignored.
 *
 * Not express's `'loopback, uniquelocal'`: it trusts every private hop, so a client the proxy saw
 * at a private address is keyed on whatever it wrote in X-Forwarded-For, a fresh bucket each time.
 */
export function trustOneProxyHop(addr: string, hop: number): boolean {
  const family = isIP(addr);
  return hop === 0 && family !== 0 && PROXY_PEERS.check(addr, family === 6 ? 'ipv6' : 'ipv4');
}
