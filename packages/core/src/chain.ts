import type { Address, Hex } from 'viem';

/** Base mainnet, the only chain agentpay v1 signs for. */
export const BASE = { id: 8453, caip2: 'eip155:8453' } as const;

/** The Base block every fork run pins (`anvil --fork-block-number`) and CODEHASH was read at. */
export const FORK_BLOCK = 53_746_400n;

export const ADDR = {
  USDC: '0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913',
  WETH: '0x4200000000000000000000000000000000000006',
  X402_BATCH_SETTLEMENT: '0x4020074e9dF2ce1deE5A9C1b5c3f541D02a10003',
  ERC3009_DEPOSIT_COLLECTOR: '0x4020806089470a89826cB9fB1f4059150b550004',
  PERMIT2_DEPOSIT_COLLECTOR: '0x4020425FAf3B746C082C2f942b4E5159887B0005',
  UNIVERSAL_ROUTER: '0xd6145b2D3F379919E8CdEda7B97e37c4b2Ca9c40' /* v2.1.2 */,
  PERMIT2: '0x000000000022D473030F116dDEE9F6B43aC78BA3',
  QUOTER_V2: '0x3d4e44Eb1374240CE5F1B871ab261CD16335B76a',
  CALIBUR: '0x000000009B1D0aF20D8C6d0A44e162d11F9b8f00' /* v1.0.0 */,
  CALIBUR_V1_1: '0x000000005c84F8Fd50b21CAC312528A64437030e' /* v1.1.0 */,
  SIMPLE_7702: '0xe6Cae83BdE06E4c305530e199D7217f42808555B',
  ENTRYPOINT_V08: '0x4337084D9E255Ff0702461CF8895CE9E3b5Ff108',
  GAS_PRICE_ORACLE: '0x420000000000000000000000000000000000000F',
} as const;

export type AddrName = keyof typeof ADDR;

/** The only 7702 delegates a payer may carry (safety rule 2). v1 compiles for Calibur only. */
export const DELEGATE_ALLOWLIST: readonly [
  typeof ADDR.CALIBUR,
  typeof ADDR.CALIBUR_V1_1,
  typeof ADDR.SIMPLE_7702,
] = [ADDR.CALIBUR, ADDR.CALIBUR_V1_1, ADDR.SIMPLE_7702] as const;

/**
 * The Calibur deployments agentpay signs for. Each salts its EIP-712 domain with its own address
 * (caliburDomain), so the delegate a payer carries decides the digest it must sign.
 */
export const CALIBUR_DELEGATES: readonly [typeof ADDR.CALIBUR, typeof ADDR.CALIBUR_V1_1] = [
  ADDR.CALIBUR,
  ADDR.CALIBUR_V1_1,
] as const;

export type CaliburDelegate = (typeof CALIBUR_DELEGATES)[number];

/**
 * The Calibur a code-less payer's first authorization targets, and the one a payee advertises.
 * v1.0.0 is the last Calibur release with a published audit (OpenZeppelin, final state v1.0.0);
 * v1.1 is accepted only for payers who already delegated to it.
 */
export const DEFAULT_DELEGATE: typeof ADDR.CALIBUR = ADDR.CALIBUR;

/** Storage slots a proxy among ADDR keeps its implementation address in. */
export const PROXY_SLOT = {
  /** bytes32(uint256(keccak256('eip1967.proxy.implementation')) - 1): the OP Stack predeploy proxies */
  EIP1967: '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc',
  /** keccak256('org.zeppelinos.proxy.implementation'): Circle's FiatTokenProxy */
  ZEPPELINOS: '0x7050c9e0f4ca769c69bd3a8ef740bc37934f8e2c036e5a723fd8ee048ed3f8c3',
} as const;

export interface ProxyPin {
  slot: Hex;
  implementation: Address;
  codehash: Hex;
}

// keccak256(eth_getCode(addr, FORK_BLOCK)), printed by scripts/pin-codehash.ts
// on 2026-11-06T06:08Z (UTC) via https://mainnet.base.org; CALIBUR_V1_1 read the same way at
// FORK_BLOCK on a fork of it later that day.
export const CODEHASH: Record<AddrName, Hex> = {
  USDC: '0xa6705a10bb756b5dea144591118be77d7af0c3eee3bf2dfe2583dcb0364fefab',
  WETH: '0x8a3a1f6a9f9dce633117adee5b458245835a8645a8c8726a26382a4622508b1c',
  X402_BATCH_SETTLEMENT: '0x76df856287b981dbf156d17cf05c21dff150df9628c5f7c3d586c27ba608760d',
  ERC3009_DEPOSIT_COLLECTOR: '0x0c2cfe8840e964588598801e8d109593fdc57e16d85f214653139c79186d1f3b',
  PERMIT2_DEPOSIT_COLLECTOR: '0x113778631c3a21174455c5935b8514b616b0a17e35f268d92a5aed9bc1234a5a',
  UNIVERSAL_ROUTER: '0x816c75fe7f6ccf8fe8b14825091e8dff301fe7ffd4b962f89b2981a747facc08',
  PERMIT2: '0xa67739abc3ede9dbdc0491636c67d6a14ac07fab9030c3f509b1eb7b11dff8ed',
  QUOTER_V2: '0xceb5b8bc35e09fc64b1c48c6b920e0d2e37d5710e4f3ef214e1a81f75acee51e',
  CALIBUR: '0x7fa1bd2edb51499cb83a324acd9d0f35b31774cf8894e26fc13ac0474f4f57a4',
  CALIBUR_V1_1: '0xba697585ba58ba66ebd095ab4c7f980ed42ad115b2e3bb9b5b9bdf167bf08b1b',
  SIMPLE_7702: '0xcc7b633aef4b2543cb8f37522adf1a401f910f0f6b2430c1eecc11f401ccfcf3',
  ENTRYPOINT_V08: '0x28f989233f4ffb52e4b168fb74df5dfa52fe0f846141774f5abc56c5604d8e46',
  GAS_PRICE_ORACLE: '0x1f958654ab06a152993e7a0ae7b6dbb0d4b19265cc9337b8789fe1353bd9dc35',
};

// The implementation behind each proxy among ADDR at FORK_BLOCK (the proxy's own code is in
// CODEHASH), printed by the same run. WETH is plain WETH9, not a proxy: both PROXY_SLOTs read 0.
export const PROXY_IMPL: Partial<Record<AddrName, ProxyPin>> = {
  USDC: {
    slot: PROXY_SLOT.ZEPPELINOS,
    implementation: '0x2Ce6311ddAE708829bc0784C967b7d77D19FD779',
    codehash: '0x11b75a237997ab8328f65b2d5a55c10f0346d0a175741ed42ddf4f2c66b9e873',
  },
  GAS_PRICE_ORACLE: {
    slot: PROXY_SLOT.EIP1967,
    implementation: '0x4f1db3c6AbD250ba86E0928471A8F7DB3AFd88F1',
    codehash: '0xe9fc7c96c4db0d6078e3d359d7e8c982c350a513cb2c31121adf5e1e8a446614',
  },
};

export const CHANNEL_DEFAULTS = {
  withdrawDelay: 86_400,
  claimIntervalSecs: 900,
  settleIntervalSecs: 3_600,
} as const;
