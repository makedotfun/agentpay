// Prints the CODEHASH and PROXY_IMPL literals for src/chain.ts: keccak256 of the runtime code of
// every ADDR entry at FORK_BLOCK, and of the implementation behind each proxy among them.
//
//   node packages/core/scripts/pin-codehash.ts
//
// AGENTPAY_FORK_RPC overrides https://mainnet.base.org; it must serve state at FORK_BLOCK. Only
// its origin is printed, so a keyed URL (Alchemy puts the key in the path) never lands in a file.
import {
  type Address,
  createPublicClient,
  getAddress,
  type Hex,
  hexToBigInt,
  http,
  keccak256,
  size,
  sliceHex,
} from 'viem';
import {
  ADDR,
  type AddrName,
  BASE,
  CODEHASH,
  FORK_BLOCK,
  PROXY_IMPL,
  PROXY_SLOT,
  type ProxyPin,
} from '../src/chain.ts';

const rpc = process.env.AGENTPAY_FORK_RPC ?? 'https://mainnet.base.org';
const client = createPublicClient({ transport: http(rpc, { retryCount: 6, retryDelay: 500 }) });

async function codehash(address: Address): Promise<Hex> {
  const code = await client.getCode({ address, blockNumber: FORK_BLOCK });
  if (code === undefined || size(code) === 0) {
    throw new Error(`${address} has no code at block ${FORK_BLOCK}`);
  }
  return keccak256(code);
}

async function proxyPin(address: Address): Promise<ProxyPin | undefined> {
  for (const slot of Object.values(PROXY_SLOT)) {
    const word = await client.getStorageAt({ address, slot, blockNumber: FORK_BLOCK });
    if (word === undefined || hexToBigInt(word) === 0n) continue;
    if (hexToBigInt(word) >> 160n !== 0n) {
      throw new Error(`${address} slot ${slot} holds ${word}, not an address`);
    }
    const implementation = getAddress(sliceHex(word, 12));
    return { slot, implementation, codehash: await codehash(implementation) };
  }
  return undefined;
}

const chainId = await client.getChainId();
if (chainId !== BASE.id) throw new Error(`RPC is on chain ${chainId}, not Base (${BASE.id})`);

const names = Object.keys(ADDR) as AddrName[];
const hashes = {} as Record<AddrName, Hex>;
const proxies: Partial<Record<AddrName, ProxyPin>> = {};
for (const name of names) {
  hashes[name] = await codehash(ADDR[name]);
  const pin = await proxyPin(ADDR[name]);
  if (pin) proxies[name] = pin;
}

const slotName = (slot: Hex): string =>
  `PROXY_SLOT.${Object.entries(PROXY_SLOT).find(([, s]) => s === slot)?.[0]}`;
const at = `${new Date().toISOString().slice(0, 16)}Z (UTC) via ${new URL(rpc).origin}`;

console.log(`// keccak256(eth_getCode(addr, FORK_BLOCK)), printed by scripts/pin-codehash.ts
// on ${at}.
export const CODEHASH: Record<AddrName, Hex> = {
${names.map((n) => `  ${n}: '${hashes[n]}',`).join('\n')}
};

// The implementation behind each proxy among ADDR at FORK_BLOCK (the proxy's own code is in
// CODEHASH), printed by the same run.
export const PROXY_IMPL: Partial<Record<AddrName, ProxyPin>> = {
${Object.entries(proxies)
  .map(
    ([n, p]) => `  ${n}: {
    slot: ${slotName(p.slot)},
    implementation: '${p.implementation}',
    codehash: '${p.codehash}',
  },`,
  )
  .join('\n')}
};`);

// What changed against the committed pins, so a refresh shows its drift at a glance.
const samePin = (a?: ProxyPin, b?: ProxyPin): boolean =>
  a?.slot === b?.slot && a?.implementation === b?.implementation && a?.codehash === b?.codehash;
const drift = [
  ...names.filter((n) => hashes[n] !== CODEHASH[n]).map((n) => `CODEHASH.${n}`),
  ...names.filter((n) => !samePin(proxies[n], PROXY_IMPL[n])).map((n) => `PROXY_IMPL.${n}`),
];
console.error(
  drift.length ? `differs from src/chain.ts: ${drift.join(', ')}` : 'matches src/chain.ts',
);
