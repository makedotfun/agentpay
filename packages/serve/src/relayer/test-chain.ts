import {
  ADDR,
  appDataOf,
  BASE,
  CALIBUR_ABI,
  caliburNonce,
  caliburTypedData,
  laneOf,
  type PayIntent,
  ROOT_KEY_HASH,
  type Route,
  type SignedBatchedCall,
  type SignedPayment,
  SignedPaymentSchema,
  toWire,
  wrapSignature,
} from '@agentpay/core';
import { compileCalls } from '@agentpay/sdk/compile';
import {
  type Address,
  type Client,
  concat,
  createClient,
  custom,
  decodeFunctionData,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
  encodePacked,
  erc20Abi,
  type Hex,
  isAddressEqual,
  keccak256,
  numberToHex,
  type PrivateKeyAccount,
  parseTransaction,
  type TransactionSerialized,
  toHex,
} from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

// Test support for the relayer's unit tests (not shipped: serve's build entry is src/index.ts).
// fakeChain() is a viem client whose transport answers the JSON-RPC the relayer sends, from a
// mutable in-memory state; signedPayment() builds a real, signed SignedPayment against it.

export const EXECUTOR_KEY: Hex = keccak256(toHex('agentpay-test:executor'));
export const EXECUTOR: Address = privateKeyToAccount(EXECUTOR_KEY).address;
/** The payee's receiver; separate from the executor unless a test says otherwise. */
export const RECEIVER: Address = privateKeyToAccount(
  keccak256(toHex('agentpay-test:receiver')),
).address;

export function testAccount(tag: string): PrivateKeyAccount {
  return privateKeyToAccount(keccak256(toHex(`agentpay-test:${tag}`)));
}

/** Calibur's runtime code, as the fake chain serves it (any non-empty bytes do). */
export const CALIBUR_RUNTIME: Hex = '0x6080604052348015600e575f5ffd5b50';

export const delegationTo = (delegate: Address): Hex => concat(['0xef0100', delegate]);

export interface Transfer {
  token: Address;
  from: Address;
  to: Address;
  value: bigint;
}

export interface SentTx {
  hash: Hex;
  raw: Hex;
  /** The parsed tx; `from` is the executor (the only sender the relayer has). */
  tx: ReturnType<typeof parseTransaction> & { from: Address };
}

export type Mined = { status: 'success' | 'reverted'; transfers: Transfer[] } | 'pending';

export interface FakeChainState {
  /** Lowercased address -> code. Calibur's own code is preset. */
  code: Map<string, Hex>;
  /** Lowercased address -> account nonce ('latest'). The executor's pending count adds sends. */
  nonce: Map<string, number>;
  /** `${payer lowercased}:${lane}` -> Calibur seq. */
  seq: Map<string, bigint>;
  /** Latest block timestamp (unix seconds). */
  time: bigint;
  blockNumber: bigint;
  baseFee: bigint;
  gasPrice: bigint;
  /** eth_estimateGas: a gas figure, a revert, or an RPC that cannot estimate type-4 txs. */
  estimate: bigint | 'revert' | 'unsupported';
  /** Applied to each accepted tx: what it moved, or 'pending' (never mined). */
  mine: (sent: SentTx) => Mined;
  /** Called per eth_sendRawTransaction; return an Error to have the node refuse the tx. */
  refuse: (sent: SentTx) => Error | undefined;
  /** GasPriceOracle.getL1Fee answer, wei. */
  l1Fee: bigint;
  clientVersion: string;
  /** QuoterV2 answer for exactly `wei` of WETH bought with USDC. */
  usdcForWei: (wei: bigint) => bigint;
  sent: SentTx[];
  receipts: Map<string, unknown>;
  /** Every RPC, in order. */
  calls: { method: string; params: unknown }[];
}

/** The params of the first `method` RPC whose params pass `where`; throws when there is none. */
export function rpcParams(
  state: FakeChainState,
  method: string,
  where: (params: unknown[]) => boolean = () => true,
): unknown[] {
  const call = state.calls.find((c) => c.method === method && where((c.params ?? []) as unknown[]));
  if (call === undefined) throw new Error(`fake chain: no ${method} call`);
  return (call.params ?? []) as unknown[];
}

/** The USDC.transfer calls inside an `execute(batch, sig)` calldata, as Transfer events. */
export function usdcTransfersOf(sent: SentTx): Transfer[] {
  const payer = sent.tx.to as Address;
  const { args } = decodeFunctionData({ abi: CALIBUR_ABI, data: sent.tx.data as Hex });
  const batch = args[0] as SignedBatchedCall;
  const transfers: Transfer[] = [];
  for (const call of batch.batchedCall.calls) {
    if (!isAddressEqual(call.to, ADDR.USDC)) continue;
    const decoded = decodeFunctionData({ abi: erc20Abi, data: call.data });
    if (decoded.functionName !== 'transfer') continue;
    const [to, value] = decoded.args;
    transfers.push({ token: ADDR.USDC, from: payer, to, value });
  }
  return transfers;
}

const BLOCK_HASH: Hex = `0x${'11'.repeat(32)}`;

function rpcReceipt(sent: SentTx, mined: Exclude<Mined, 'pending'>, blockNumber: bigint) {
  return {
    blockHash: BLOCK_HASH,
    blockNumber: numberToHex(blockNumber),
    contractAddress: null,
    cumulativeGasUsed: numberToHex(150_000n),
    effectiveGasPrice: numberToHex(1_000_000n),
    from: EXECUTOR,
    gasUsed: numberToHex(150_000n),
    logs: mined.transfers.map((t, i) => ({
      address: t.token,
      topics: encodeEventTopics({
        abi: erc20Abi,
        eventName: 'Transfer',
        args: { from: t.from, to: t.to },
      }),
      data: encodeAbiParameters([{ type: 'uint256' }], [t.value]),
      blockHash: BLOCK_HASH,
      blockNumber: numberToHex(blockNumber),
      transactionHash: sent.hash,
      transactionIndex: '0x0',
      logIndex: numberToHex(i),
      removed: false,
    })),
    logsBloom: `0x${'00'.repeat(256)}`,
    status: mined.status === 'success' ? '0x1' : '0x0',
    to: sent.tx.to,
    transactionHash: sent.hash,
    transactionIndex: '0x0',
    type: sent.tx.type === 'eip7702' ? '0x4' : '0x2',
  };
}

const QUOTER_ABI = [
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

const L1_FEE_ABI = [
  {
    type: 'function',
    name: 'getL1Fee',
    stateMutability: 'view',
    inputs: [{ name: '_data', type: 'bytes' }],
    outputs: [{ name: '', type: 'uint256' }],
  },
] as const;

function rpcError(message: string, code: number, data?: Hex): Error {
  return Object.assign(new Error(message), { code, ...(data === undefined ? {} : { data }) });
}

export function fakeChain(init: Partial<FakeChainState> = {}): {
  client: Client;
  state: FakeChainState;
  /** Mines every tx still pending (its `mine` said so) with the default outcome, or `outcome`. */
  minePending: (outcome?: (sent: SentTx) => Exclude<Mined, 'pending'>) => void;
} {
  const state: FakeChainState = {
    code: new Map([[ADDR.CALIBUR.toLowerCase(), CALIBUR_RUNTIME]]),
    nonce: new Map(),
    seq: new Map(),
    time: BigInt(Math.floor(Date.now() / 1000)),
    blockNumber: 1_000n,
    baseFee: 5_000_000n,
    gasPrice: 6_000_000n,
    estimate: 180_000n,
    mine: (sent) => ({ status: 'success', transfers: usdcTransfersOf(sent) }),
    refuse: () => undefined,
    l1Fee: 2_770_489_333n,
    clientVersion: 'reth/v1.9.0',
    usdcForWei: (wei) => (wei * 2_231n) / 10n ** 12n + 1n,
    sent: [],
    receipts: new Map(),
    calls: [],
    ...init,
  };

  const block = () => ({
    number: numberToHex(state.blockNumber),
    hash: BLOCK_HASH,
    parentHash: BLOCK_HASH,
    timestamp: numberToHex(state.time),
    baseFeePerGas: numberToHex(state.baseFee),
    gasLimit: numberToHex(30_000_000n),
    gasUsed: '0x0',
    miner: ADDR.WETH,
    nonce: '0x0000000000000000',
    difficulty: '0x0',
    extraData: '0x',
    logsBloom: `0x${'00'.repeat(256)}`,
    transactions: [],
    uncles: [],
  });

  const ethCall = (tx: { to: Address; data: Hex }, override: unknown): Hex => {
    if (isAddressEqual(tx.to, ADDR.QUOTER_V2)) {
      const { args } = decodeFunctionData({ abi: QUOTER_ABI, data: tx.data });
      return encodeFunctionResult({
        abi: QUOTER_ABI,
        functionName: 'quoteExactOutputSingle',
        result: [state.usdcForWei(args[0].amount), 0n, 0, 0n],
      });
    }
    if (isAddressEqual(tx.to, ADDR.GAS_PRICE_ORACLE)) {
      decodeFunctionData({ abi: L1_FEE_ABI, data: tx.data });
      return encodeFunctionResult({
        abi: L1_FEE_ABI,
        functionName: 'getL1Fee',
        result: state.l1Fee,
      });
    }
    // eth_call's third param, the state override: { [address]: { code } }.
    const overrideCode =
      typeof override === 'object' && override !== null
        ? Object.entries(override as Record<string, { code?: Hex }>).find(
            ([address]) => address.toLowerCase() === tx.to.toLowerCase(),
          )?.[1].code
        : undefined;
    const code = overrideCode ?? state.code.get(tx.to.toLowerCase());
    if (code === undefined) return '0x';
    const { functionName, args } = decodeFunctionData({ abi: CALIBUR_ABI, data: tx.data });
    if (functionName !== 'getSeq') throw new Error(`unexpected eth_call ${functionName}`);
    const seq = state.seq.get(`${tx.to.toLowerCase()}:${args[0]}`) ?? 0n;
    return encodeFunctionResult({ abi: CALIBUR_ABI, functionName: 'getSeq', result: seq });
  };

  const request = async ({ method, params }: { method: string; params?: unknown }) => {
    state.calls.push({ method, params });
    const p = (params ?? []) as unknown[];
    switch (method) {
      case 'eth_chainId':
        return numberToHex(BASE.id);
      case 'web3_clientVersion':
        return state.clientVersion;
      case 'eth_blockNumber':
        return numberToHex(state.blockNumber);
      case 'eth_getBlockByNumber':
        return block();
      case 'eth_gasPrice':
        return numberToHex(state.gasPrice);
      case 'eth_maxPriorityFeePerGas':
        return numberToHex(1_000_000n);
      case 'eth_getCode':
        return state.code.get(String(p[0]).toLowerCase()) ?? '0x';
      case 'eth_getTransactionCount': {
        const address = String(p[0]).toLowerCase();
        const base = state.nonce.get(address) ?? 0;
        if (p[1] !== 'pending') return numberToHex(base);
        return numberToHex(
          base + state.sent.filter((s) => s.tx.from.toLowerCase() === address).length,
        );
      }
      case 'eth_call':
        return ethCall(p[0] as { to: Address; data: Hex }, p[2]);
      case 'eth_estimateGas':
        if (state.estimate === 'revert') {
          throw rpcError('execution reverted', 3, '0x756688fe');
        }
        if (state.estimate === 'unsupported') {
          throw rpcError('the method eth_estimateGas does not accept authorizationList', -32601);
        }
        return numberToHex(state.estimate);
      case 'eth_sendRawTransaction': {
        const raw = p[0] as Hex;
        const tx = parseTransaction(raw as TransactionSerialized);
        const sent: SentTx = { hash: keccak256(raw), raw, tx: { ...tx, from: EXECUTOR } };
        const refusal = state.refuse(sent);
        if (refusal !== undefined) throw refusal;
        state.sent.push(sent);
        const mined = state.mine(sent);
        if (mined !== 'pending') {
          state.blockNumber += 1n;
          state.receipts.set(sent.hash, rpcReceipt(sent, mined, state.blockNumber));
        }
        return sent.hash;
      }
      case 'eth_getTransactionReceipt':
        return state.receipts.get(String(p[0])) ?? null;
      default:
        throw new Error(`fake chain: unexpected RPC ${method}`);
    }
  };

  const minePending = (
    outcome: (sent: SentTx) => Exclude<Mined, 'pending'> = (sent) => ({
      status: 'success',
      transfers: usdcTransfersOf(sent),
    }),
  ) => {
    for (const sent of state.sent) {
      if (state.receipts.has(sent.hash)) continue;
      state.blockNumber += 1n;
      state.receipts.set(sent.hash, rpcReceipt(sent, outcome(sent), state.blockNumber));
    }
  };

  const client = createClient({
    transport: custom({ request } as never, { retryCount: 0 }),
    pollingInterval: 5,
  });
  return { client, state, minePending };
}

export interface PaymentSpec {
  payer: PrivateKeyAccount;
  receiver?: Address;
  executor?: Address;
  /** Default 'direct' (USDC -> USDC transfer). */
  route?: 'direct' | 'v3';
  buyAmount?: bigint;
  /** Default now + 120. */
  validTo?: number;
  seq?: bigint;
  laneIndex?: bigint;
  paymentId?: string;
  /** The 7702 authorization's nonce; null leaves the authorization off. Default 0. */
  authorizationNonce?: number | null;
  /** Delegate the authorization names. Default Calibur. */
  delegate?: Address;
  /** Who signs the authorization. Default the payer. */
  authorizer?: PrivateKeyAccount;
  gasLeg?: { to: Address; amount: bigint };
  /**
   * Set on the intent after the calls are compiled, so the batch pays the receiver only: an intent
   * fee its calls do not pay. A relayed payment recompiles the calls with the fee and re-signs.
   */
  fee?: { to: Address; amount: bigint };
}

let paymentCounter = 0;

/** A SignedPayment as the SDK would build it: compiled calls, Calibur-signed, with its wire form. */
export async function signedPayment(spec: PaymentSpec): Promise<{
  payment: SignedPayment;
  wire: Record<string, unknown> & {
    intent: Record<string, unknown>;
    batch: Record<string, unknown> & { batchedCall: { calls: Record<string, unknown>[] } };
    authorization?: Record<string, unknown>;
  };
}> {
  const receiver = spec.receiver ?? RECEIVER;
  const direct = (spec.route ?? 'direct') === 'direct';
  const buyAmount = spec.buyAmount ?? 1_000_000n;
  const paymentId = spec.paymentId ?? `pay_test_${String(++paymentCounter).padStart(8, '0')}`;
  const lane = laneOf(receiver, spec.laneIndex ?? 0n);
  const seq = spec.seq ?? 0n;
  const intent: PayIntent = {
    v: 2,
    chainId: BASE.id,
    payer: spec.payer.address,
    receiver,
    buyToken: ADDR.USDC,
    buyAmount,
    sellToken: direct ? ADDR.USDC : ADDR.WETH,
    sellAmountMax: direct ? buyAmount : 452_000_000_000_000n,
    validTo: spec.validTo ?? Math.floor(Date.now() / 1000) + 120,
    lane,
    seq,
    appData: appDataOf(paymentId),
    ...(spec.gasLeg === undefined ? {} : { gasLeg: spec.gasLeg }),
  };
  const route: Route = direct
    ? { kind: 'direct' }
    : {
        kind: 'v3',
        path: encodePacked(['address', 'uint24', 'address'], [ADDR.USDC, 500, ADDR.WETH]),
        fees: [500],
        quotedIn: 449_000_000_000_000n,
      };
  const batch: SignedBatchedCall = {
    batchedCall: { calls: compileCalls(intent, route), revertOnFailure: true },
    nonce: caliburNonce(lane, seq),
    keyHash: ROOT_KEY_HASH,
    executor: spec.executor ?? EXECUTOR,
    deadline: BigInt(intent.validTo),
  };
  const signature = wrapSignature(
    await spec.payer.signTypedData(caliburTypedData(spec.payer.address, batch) as never),
  );
  const authNonce = spec.authorizationNonce === undefined ? 0 : spec.authorizationNonce;
  let authorization: SignedPayment['authorization'];
  if (authNonce !== null) {
    const signed = await (spec.authorizer ?? spec.payer).signAuthorization({
      address: spec.delegate ?? ADDR.CALIBUR,
      chainId: BASE.id,
      nonce: authNonce,
    });
    authorization = {
      chainId: BASE.id,
      address: signed.address,
      nonce: signed.nonce,
      yParity: signed.yParity === 1 ? 1 : 0,
      r: signed.r,
      s: signed.s,
    };
  }
  const payment: SignedPayment = {
    paymentId,
    intent: spec.fee === undefined ? intent : { ...intent, fee: spec.fee },
    route,
    batch,
    signature,
    ...(authorization === undefined ? {} : { authorization }),
  };
  return { payment, wire: toWire(SignedPaymentSchema, payment) as never };
}
