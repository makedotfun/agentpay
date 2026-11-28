// Funding and time on the fork. ETH goes only to the relayers (B, AUTH, C) by `anvil_setBalance`;
// tokens come from holders impersonated at FORK_BLOCK, whose own gas ETH is the only other ETH
// minted. Every transfer is a real tx, logged to txs.json. `warp`, `snapshot` and `revert` wrap
// anvil's test methods.
import { ADDR, FORK_BLOCK } from '@agentpay/core';
import {
  type Address,
  createTestClient,
  createWalletClient,
  erc20Abi,
  getAddress,
  type Hex,
  http,
  type PublicClient,
  parseEther,
  type TestClient,
  type WalletClient,
} from 'viem';
import type { RoleName, Roles } from './keys.ts';
import { sendLogged } from './txlog.ts';

/** cbBTC (Coinbase Wrapped BTC, 8 decimals) on Base: the first hop of the 2-hop cbBTC→WETH→USDC row. */
export const CBBTC: Address = '0xcbB7C0000aB88B473b1f5aFd9ef808440eed33Bf';

/**
 * Who each token is impersonated from, pinned at FORK_BLOCK 53746400 (read on Base mainnet,
 * 2026-11-05): WETH the fork proof's holder (an EIP-1167 proxy, 296.2 WETH); USDC an EOA hot
 * wallet with 2,134,950.07 USDC; cbBTC Morpho Blue (40,739.5 cbBTC; no EOA moved cbBTC in the 60
 * blocks before the fork). anvil impersonates contracts as well as EOAs.
 */
export const TOKEN_HOLDERS: Readonly<Record<'WETH' | 'USDC' | 'CBBTC', Address>> = {
  WETH: '0xcDAC0d6c6C59727a65F871236188350531885C43',
  USDC: '0x2CfF890f0378a11913B6129B2E97417a2c302680',
  CBBTC: '0xBBBBBbbBBb9cC5e90e3b3Af64bdAF62C37EEFFCb',
};

/** fundUsdc refuses a USDC holder below this at FORK_BLOCK: 1,000 USDC. */
export const USDC_HOLDER_MIN = 1_000_000_000n;

/** The roles that send txs and so hold ETH. A pays no gas, ever; TREASURY and FEE never send. */
export const RELAYER_ROLES = ['B', 'AUTH', 'C'] as const;
export type RelayerRole = (typeof RELAYER_ROLES)[number];

/** A fork surface's handle: the anvil RPC, its public client, and the run dir txs.json lives in. */
export interface ForkContext {
  rpcUrl: string;
  client: PublicClient;
  run: string;
}

const testClients = new Map<string, TestClient<'anvil'>>();
const walletClients = new Map<string, WalletClient>();

export function testClientOf(ctx: Pick<ForkContext, 'rpcUrl'>): TestClient<'anvil'> {
  let c = testClients.get(ctx.rpcUrl);
  if (!c) {
    c = createTestClient({ mode: 'anvil', transport: http(ctx.rpcUrl) });
    testClients.set(ctx.rpcUrl, c);
  }
  return c;
}

/** A wallet client on the fork for JSON-RPC accounts (impersonated addresses). */
export function walletClientOf(ctx: Pick<ForkContext, 'rpcUrl'>): WalletClient {
  let c = walletClients.get(ctx.rpcUrl);
  if (!c) {
    c = createWalletClient({ transport: http(ctx.rpcUrl) });
    walletClients.set(ctx.rpcUrl, c);
  }
  return c;
}

/** Set a relayer's ETH balance (default 1 ETH). Any other role throws: A holds 0 ETH at every block. */
export async function fundEth(
  ctx: ForkContext,
  roles: Pick<Roles, RelayerRole>,
  role: RelayerRole,
  wei: bigint = parseEther('1'),
): Promise<void> {
  if (!(RELAYER_ROLES as readonly string[]).includes(role)) {
    throw new Error(`fundEth: ${role as RoleName} is not a relayer (${RELAYER_ROLES.join(', ')})`);
  }
  await testClientOf(ctx).setBalance({ address: roles[role].address, value: wei });
}

export interface FundTokenOptions {
  token: Address;
  to: Address;
  amount: bigint;
  /** Defaults to the pinned TOKEN_HOLDERS entry for `token`. */
  holder?: Address;
  /** The txs.json label; default `fund <token> → <to>`. */
  label?: string;
}

function pinnedHolder(token: Address): Address | undefined {
  const t = getAddress(token);
  if (t === getAddress(ADDR.WETH)) return TOKEN_HOLDERS.WETH;
  if (t === getAddress(ADDR.USDC)) return TOKEN_HOLDERS.USDC;
  if (t === getAddress(CBBTC)) return TOKEN_HOLDERS.CBBTC;
  return undefined;
}

/**
 * Move `amount` of `token` from its impersonated holder to `to` in one logged transfer, and check
 * `to`'s balance grew by exactly that. The holder gets 1 ETH for gas; nothing else is minted.
 */
export async function fundToken(ctx: ForkContext, opts: FundTokenOptions): Promise<Hex> {
  const holder = opts.holder ?? pinnedHolder(opts.token);
  if (!holder) throw new Error(`fundToken: no pinned holder for ${opts.token}; pass holder`);
  const balanceOf = (account: Address): Promise<bigint> =>
    ctx.client.readContract({
      address: opts.token,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [account],
    });
  const [held, before] = await Promise.all([balanceOf(holder), balanceOf(opts.to)]);
  if (held < opts.amount) {
    throw new Error(
      `fundToken: holder ${holder} has ${held} of ${opts.token}, needs ${opts.amount}`,
    );
  }
  const test = testClientOf(ctx);
  await test.impersonateAccount({ address: holder });
  let hash: Hex;
  try {
    await test.setBalance({ address: holder, value: parseEther('1') });
    const receipt = await sendLogged(
      {
        run: ctx.run,
        client: ctx.client,
        label: opts.label ?? `fund ${opts.token} → ${opts.to}`,
        from: holder,
        to: opts.token,
      },
      () =>
        walletClientOf(ctx).writeContract({
          account: holder,
          chain: null,
          address: opts.token,
          abi: erc20Abi,
          functionName: 'transfer',
          args: [opts.to, opts.amount],
        }),
    );
    if (receipt.status !== 'success') {
      throw new Error(`fundToken: transfer ${receipt.transactionHash} reverted (see txs.json)`);
    }
    hash = receipt.transactionHash;
  } finally {
    await test.stopImpersonatingAccount({ address: holder });
  }
  const after = await balanceOf(opts.to);
  if (after - before !== opts.amount) {
    throw new Error(
      `fundToken: ${opts.to} gained ${after - before} of ${opts.token}, not ${opts.amount}`,
    );
  }
  return hash;
}

/** WETH from the fork proof's holder `0xcDAC0d6c…5C43`. */
export function fundWeth(ctx: ForkContext, to: Address, amount: bigint): Promise<Hex> {
  return fundToken(ctx, { token: ADDR.WETH, to, amount, label: `fund WETH → ${to}` });
}

/** USDC from the pinned holder, after asserting it held ≥ 1,000 USDC at FORK_BLOCK. */
export async function fundUsdc(ctx: ForkContext, to: Address, amount: bigint): Promise<Hex> {
  const atFork = await ctx.client.readContract({
    address: ADDR.USDC,
    abi: erc20Abi,
    functionName: 'balanceOf',
    args: [TOKEN_HOLDERS.USDC],
    blockNumber: FORK_BLOCK,
  });
  if (atFork < USDC_HOLDER_MIN) {
    throw new Error(
      `USDC holder ${TOKEN_HOLDERS.USDC} has ${atFork} at FORK_BLOCK ${FORK_BLOCK}, below ${USDC_HOLDER_MIN}`,
    );
  }
  return fundToken(ctx, { token: ADDR.USDC, to, amount, label: `fund USDC → ${to}` });
}

/** Move chain time forward `seconds` and mine one block; resolves with that block's timestamp. */
export async function warp(ctx: ForkContext, seconds: number | bigint): Promise<bigint> {
  const test = testClientOf(ctx);
  await test.increaseTime({ seconds: Number(seconds) });
  await test.mine({ blocks: 1 });
  const block = await ctx.client.getBlock({ blockTag: 'latest' });
  return block.timestamp;
}

/** `evm_snapshot`: the id `revert` takes. anvil drops a snapshot once it is reverted to. */
export function snapshot(ctx: Pick<ForkContext, 'rpcUrl'>): Promise<Hex> {
  return testClientOf(ctx).snapshot();
}

/** `evm_revert` to `id`; throws when anvil refuses it (an unknown or already used id). */
export async function revert(ctx: Pick<ForkContext, 'rpcUrl'>, id: Hex): Promise<void> {
  const test = testClientOf(ctx);
  const request = test.request as unknown as (args: {
    method: 'evm_revert';
    params: [Hex];
  }) => Promise<boolean>;
  if (!(await request({ method: 'evm_revert', params: [id] }))) {
    throw new Error(`evm_revert ${id} refused: unknown or already used snapshot`);
  }
}
