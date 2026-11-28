import {
  ADDR,
  AgentpayError,
  appDataOf,
  assertNotForkL1,
  BASE,
  caliburNonce,
  DEFAULT_DELEGATE,
  ErrorCode,
  encodeCaliburExecute,
  laneOf,
  type PayIntent,
  ROOT_KEY_HASH,
  type Route,
  type SignedBatchedCall,
  wrapSignature,
} from '@agentpay/core';
import { compileCalls } from '@agentpay/sdk/compile';
import {
  type Address,
  type Client,
  concat,
  encodePacked,
  getAddress,
  type Hex,
  keccak256,
  serializeTransaction,
  slice,
  toHex,
} from 'viem';
import { getGasPrice, readContract, simulateContract } from 'viem/actions';
import { z } from 'zod';
import { FALLBACK_GAS } from './broadcast.ts';

// What one relayed payment costs the payee in gas, in USDC: the 402 `amount` is the route's
// price plus this (the payee prices gas into X; no gasLeg by default). The L2 fee comes from the
// RPC. The L1 data fee comes from Base's GasPriceOracle on mainnet only: a fork charges 0 or
// anvil's flat fee, so a fork prices L1 from a recorded fixture or not at all (rule 8).

export type GasNetwork = 'base' | 'base-fork';

/** Base's OP-stack GasPriceOracle predeploy, `getL1Fee(unsigned RLP tx)`. */
export const GAS_PRICE_ORACLE_ABI = [
  {
    type: 'function',
    name: 'getL1Fee',
    stateMutability: 'view',
    inputs: [{ name: '_data', type: 'bytes' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

const QUOTE_EXACT_OUTPUT_SINGLE_ABI = [
  {
    type: 'function',
    name: 'quoteExactOutputSingle',
    stateMutability: 'nonpayable',
    inputs: [
      {
        name: 'params',
        type: 'tuple',
        components: [
          { name: 'tokenIn', type: 'address' },
          { name: 'tokenOut', type: 'address' },
          { name: 'amount', type: 'uint256' },
          { name: 'fee', type: 'uint24' },
          { name: 'sqrtPriceLimitX96', type: 'uint160' },
        ],
      },
    ],
    outputs: [
      { name: 'amountIn', type: 'uint256' },
      { name: 'sqrtPriceX96After', type: 'uint160' },
      { name: 'initializedTicksCrossed', type: 'uint32' },
      { name: 'gasEstimate', type: 'uint256' },
    ],
  },
] as const;

/** The USDC/WETH pool gas is converted through: the deepest tier on Base. */
const USDC_WETH_FEE = 500;

export interface L1FeeFixture {
  /** Wei. */
  l1Fee: bigint;
}

/**
 * A recorded L1 fee (e2e `fixtures/l1fee-53746400.json`): `{ "l1Fee": "<wei>", ... }`. A bigint
 * passes too, so an already-parsed fixture (a parsed ServeConfig handed to serve()) parses again.
 */
export const L1FeeFixtureSchema: z.ZodType<L1FeeFixture, { l1Fee: bigint | string | number }> =
  z.object({
    l1Fee: z
      .union([z.bigint().nonnegative(), z.string().regex(/^\d+$/), z.int().nonnegative()])
      .transform((wei) => BigInt(wei)),
  });

export interface GasPricerOptions {
  client: Client;
  network: GasNetwork;
  /** Required on 'base-fork', refused on 'base'. */
  l1FeeFixture?: L1FeeFixture;
  /** Gas units one settlement is priced at. Default FALLBACK_GAS. */
  gasUnits?: bigint;
  /** How long one gas quote is reused, ms. Default GAS_QUOTE_TTL_MS; 0 quotes afresh every call. */
  quoteTtlMs?: number;
  /** The clock the quote's age is read on, ms. Default Date.now. */
  now?: () => number;
}

/**
 * About one Base block (2 s): every quote and verify inside it prices gas off the same reads, so
 * a burst of public requests costs one gas-price read and one quoter call, not one per request.
 */
export const GAS_QUOTE_TTL_MS = 2_000;

export interface GasCost {
  /** Wei: gas price from the RPC x gasUnits. */
  l2Fee: bigint;
  /** Wei. */
  l1Fee: bigint;
  /** l2Fee + l1Fee. */
  wei: bigint;
  /** USDC units that buy `wei` of WETH right now (QuoterV2). */
  usdc: bigint;
}

function templateAddress(tag: string): Address {
  return getAddress(slice(keccak256(toHex(`agentpay:l1-template:${tag}`)), 12));
}

function templateWord(tag: string): Hex {
  return keccak256(toHex(`agentpay:l1-template:${tag}`));
}

/**
 * A representative first payment: WETH -> USDC over one v3 hop, with the 7702 authorization.
 * Its unsigned type-4 tx is what getL1Fee prices (the oracle pads for the signature itself).
 */
export function l1FeeTemplateTx(gas: bigint = FALLBACK_GAS): Hex {
  const payer = templateAddress('payer');
  const receiver = templateAddress('receiver');
  const intent: PayIntent = {
    v: 2,
    chainId: BASE.id,
    payer,
    receiver,
    buyToken: ADDR.USDC,
    buyAmount: 1_000_000n,
    sellToken: ADDR.WETH,
    sellAmountMax: 452_000_000_000_000n,
    validTo: 1_900_000_000,
    lane: laneOf(receiver),
    seq: 0n,
    appData: appDataOf('pay_l1_fee_template'),
  };
  const route: Route = {
    kind: 'v3',
    path: encodePacked(['address', 'uint24', 'address'], [ADDR.USDC, USDC_WETH_FEE, ADDR.WETH]),
    fees: [USDC_WETH_FEE],
    quotedIn: 449_000_000_000_000n,
  };
  const batch: SignedBatchedCall = {
    batchedCall: { calls: compileCalls(intent, route), revertOnFailure: true },
    nonce: caliburNonce(intent.lane, intent.seq),
    keyHash: ROOT_KEY_HASH,
    executor: receiver,
    deadline: BigInt(intent.validTo),
  };
  const signature = wrapSignature(concat([templateWord('r'), templateWord('s'), '0x1b']));
  return serializeTransaction({
    type: 'eip7702',
    chainId: BASE.id,
    nonce: 1,
    gas,
    maxFeePerGas: 10_000_000n,
    maxPriorityFeePerGas: 1_000_000n,
    to: payer,
    data: encodeCaliburExecute(batch, signature),
    authorizationList: [
      {
        address: DEFAULT_DELEGATE,
        chainId: BASE.id,
        nonce: 0,
        yParity: 0,
        r: templateWord('auth-r'),
        s: templateWord('auth-s'),
      },
    ],
  });
}

export class GasPricer {
  private readonly client: Client;
  private readonly network: GasNetwork;
  private readonly fixture: L1FeeFixture | undefined;
  private readonly gasUnits: bigint;
  private readonly quoteTtlMs: number;
  private readonly now: () => number;
  private mainnetChecked: Promise<void> | undefined;
  private quoted: { at: number; cost: Promise<GasCost> } | undefined;

  /** Throws FORK_L1_PRICING for a 'base-fork' pricer without a fixture (rule 8). */
  constructor(options: GasPricerOptions) {
    this.client = options.client;
    this.network = options.network;
    this.fixture = options.l1FeeFixture;
    this.gasUnits = options.gasUnits ?? FALLBACK_GAS;
    this.quoteTtlMs = options.quoteTtlMs ?? GAS_QUOTE_TTL_MS;
    this.now = options.now ?? Date.now;
    if (this.network === 'base-fork' && this.fixture === undefined) {
      throw new AgentpayError(
        ErrorCode.FORK_L1_PRICING,
        'a base-fork payee prices L1 from a recorded fixture (rule 8); pass l1FeeFixture',
      );
    }
    if (this.network === 'base' && this.fixture !== undefined) {
      throw new AgentpayError(
        ErrorCode.FORK_L1_PRICING,
        'an L1 fee fixture is for base-fork only; Base mainnet prices L1 from the GasPriceOracle',
      );
    }
    // A fixture recorded off a fork would carry the fork's signature (0 or anvil's flat fee).
    if (this.fixture !== undefined) {
      assertNotForkL1({ clientVersion: 'l1-fee-fixture', l1Fee: this.fixture.l1Fee });
    }
  }

  /** Wei: the RPC's gas price x gasUnits. */
  async l2Fee(): Promise<bigint> {
    return (await getGasPrice(this.client)) * this.gasUnits;
  }

  /** Wei: the fixture on a fork; GasPriceOracle.getL1Fee of the template tx on mainnet. */
  async l1Fee(): Promise<bigint> {
    if (this.network === 'base-fork') return (this.fixture as L1FeeFixture).l1Fee;
    await this.assertMainnet();
    return readContract(this.client, {
      address: ADDR.GAS_PRICE_ORACLE,
      abi: GAS_PRICE_ORACLE_ABI,
      functionName: 'getL1Fee',
      args: [l1FeeTemplateTx(this.gasUnits)],
    });
  }

  /** USDC units that buy `wei` of WETH: the quoter's exact-out amountIn (rounded up by the pool). */
  async weiToUsdc(wei: bigint): Promise<bigint> {
    if (wei === 0n) return 0n;
    const { result } = await simulateContract(this.client, {
      address: ADDR.QUOTER_V2,
      abi: QUOTE_EXACT_OUTPUT_SINGLE_ABI,
      functionName: 'quoteExactOutputSingle',
      args: [
        {
          tokenIn: ADDR.USDC,
          tokenOut: ADDR.WETH,
          amount: wei,
          fee: USDC_WETH_FEE,
          sqrtPriceLimitX96: 0n,
        },
      ],
    });
    return result[0];
  }

  /**
   * One settlement's gas, quoted at most once per quoteTtlMs (about a Base block): calls inside
   * the window, concurrent ones included, share one read. A failed read is dropped, so the next
   * call reads again.
   */
  gasCost(): Promise<GasCost> {
    const now = this.now();
    if (this.quoted !== undefined && now - this.quoted.at < this.quoteTtlMs) {
      return this.quoted.cost;
    }
    const quoted = { at: now, cost: this.readGasCost() };
    this.quoted = quoted;
    quoted.cost.catch(() => {
      if (this.quoted === quoted) this.quoted = undefined;
    });
    return quoted.cost;
  }

  /** USDC units of one settlement's gas: relay mode's fee floor and the quote's gas leg. */
  async gasUsdc(): Promise<bigint> {
    return (await this.gasCost()).usdc;
  }

  private async readGasCost(): Promise<GasCost> {
    const [l2Fee, l1Fee] = await Promise.all([this.l2Fee(), this.l1Fee()]);
    const wei = l2Fee + l1Fee;
    return { l2Fee, l1Fee, wei, usdc: await this.weiToUsdc(wei) };
  }

  // 'base' must really be Base: an anvil/hardhat RPC under a mainnet config is refused (rule 8).
  private assertMainnet(): Promise<void> {
    this.mainnetChecked ??= this.client
      .request({ method: 'web3_clientVersion' })
      .then((clientVersion) => assertNotForkL1({ clientVersion: String(clientVersion) }));
    this.mainnetChecked.catch(() => {
      this.mainnetChecked = undefined;
    });
    return this.mainnetChecked;
  }
}
