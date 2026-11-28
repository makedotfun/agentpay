// Every tx a fork surface sends lands in `<run>/txs.json`: hash, sender, gas, status, and for a
// revert the 4-byte selector decoded against the errors this stack can hit (Calibur, Permit2,
// Universal Router, x402BatchSettlement, Error(string), Panic). A send that failed before it had a
// hash is logged too.
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  type Abi,
  type Address,
  BaseError,
  decodeErrorResult,
  type Hash,
  type Hex,
  isHex,
  type PublicClient,
  parseAbi,
  type TransactionReceipt,
} from 'viem';
import { currentSurface } from '../lib/env.ts';

export const TXS_FILE = 'txs.json';

/** Errors decoded by name; Error(string) and Panic(uint256) are viem built-ins. */
export const KNOWN_ERRORS: Abi = parseAbi([
  // Calibur (Uniswap/calibur ICalibur, INonceManager, IKeyManagement, BaseAuthorization)
  'error CallFailed(bytes reason)',
  'error InvalidSignature()',
  'error SignatureExpired()',
  'error Unauthorized()',
  'error InvalidNonce()',
  'error ExcessiveInvalidation()',
  'error KeyDoesNotExist()',
  'error KeyExpired(uint40 expiration)',
  'error OnlyAdminCanSelfCall()',
  'error OnlyAdminCanCallEntryPoint()',
  'error UnsupportedExecutionMode()',
  // Permit2
  'error AllowanceExpired(uint256 deadline)',
  'error InsufficientAllowance(uint256 amount)',
  'error InvalidAmount(uint256 maxAmount)',
  'error SignatureExpired(uint256 signatureDeadline)',
  // OpenZeppelin v5 ERC-20 (USDC's FiatToken reverts with Error(string) instead)
  'error ERC20InsufficientBalance(address sender, uint256 balance, uint256 needed)',
  'error ERC20InsufficientAllowance(address spender, uint256 allowance, uint256 needed)',
  // Universal Router v2
  'error ExecutionFailed(uint256 commandIndex, bytes message)',
  'error TransactionDeadlinePassed()',
  'error V3TooLittleReceived()',
  'error V3TooMuchRequested()',
  'error V3InvalidSwap()',
  'error InsufficientToken()',
  'error InsufficientETH()',
  // x402BatchSettlement (x402-foundation/x402 84ffb641 contracts/evm/src/x402BatchSettlement.sol,
  // sha256 42ef0aac… = the Blockscout-verified source). `@x402/evm`'s batchSettlementABI ships no
  // error fragments. InvalidSignature() is Calibur's above: same signature, same selector.
  'error InvalidChannel()',
  'error ZeroDeposit()',
  'error DepositOverflow()',
  'error NotReceiverAuthorizer()',
  'error NotAuthorizedToClaim()',
  'error NotAuthorizedToRefund()',
  'error ClaimExceedsCeiling()',
  'error ClaimExceedsBalance()',
  'error WithdrawalAlreadyPending()',
  'error WithdrawalNotPending()',
  'error NotAuthorizedToFinalizeWithdraw()',
  'error WithdrawDelayNotElapsed()',
  'error NothingToWithdraw()',
  'error WithdrawAmountExceedsAvailable()',
  'error WithdrawDelayOutOfRange()',
  'error EmptyBatch()',
  'error DepositCollectionFailed()',
  'error InvalidCollector()',
  'error InvalidRefundNonce()',
  'error ZeroRefund()',
  // its deposit collectors (periphery/DepositCollector.sol) and the OpenZeppelin v5 libraries it uses
  'error OnlyX402BatchSettlement()',
  'error InvalidX402BatchSettlementAddress()',
  'error ReentrancyGuardReentrantCall()',
  'error SafeERC20FailedOperation(address token)',
  'error ECDSAInvalidSignature()',
  'error ECDSAInvalidSignatureLength(uint256 length)',
  'error ECDSAInvalidSignatureS(bytes32 s)',
]);

export interface RevertInfo {
  /** The first 4 bytes of the revert data, or `0x` for an empty revert. */
  selector: Hex;
  /** `InvalidNonce`, `Error`, `Panic` … or null for a selector no known ABI names. */
  name: string | null;
  args: string[];
  data: Hex;
}

export interface TxRecord {
  label: string;
  surface: string | null;
  at: string;
  hash: Hash | null;
  from: Address | null;
  to: Address | null;
  status: 'success' | 'reverted' | 'unsent';
  block: string | null;
  gasUsed: string | null;
  effectiveGasPrice: string | null;
  type: string | null;
  revert: RevertInfo | null;
  /** Why a send failed before it had a hash (estimateGas revert, RPC refusal). */
  error: string | null;
}

/** Decode revert data: its selector always, its name and args when a known error matches. */
export function decodeRevert(data: Hex): RevertInfo {
  const selector = (data.length >= 10 ? data.slice(0, 10) : data) as Hex;
  try {
    const { errorName, args } = decodeErrorResult({ abi: KNOWN_ERRORS, data });
    return { selector, name: errorName, args: (args ?? []).map(String), data };
  } catch {
    return { selector, name: null, args: [], data };
  }
}

/** The revert data a viem error carries anywhere in its cause chain, if any. */
export function revertDataOf(error: unknown): Hex | undefined {
  let found: Hex | undefined;
  const look = (e: unknown): boolean => {
    if (typeof e !== 'object' || e === null) return false;
    const o = e as { raw?: unknown; data?: unknown };
    for (const v of [o.raw, o.data, (o.data as { data?: unknown } | undefined)?.data]) {
      if (typeof v === 'string' && isHex(v)) {
        found = v;
        return true;
      }
    }
    return false;
  };
  if (error instanceof BaseError) error.walk(look);
  else {
    let e: unknown = error;
    while (e && !look(e)) e = (e as { cause?: unknown }).cause;
  }
  return found;
}

export function readTxLog(run: string): TxRecord[] {
  const file = join(run, TXS_FILE);
  if (!existsSync(file)) return [];
  return JSON.parse(readFileSync(file, 'utf8')) as TxRecord[];
}

/** Append one record (read, push, rename over: a reader never sees a half-written file). */
export function appendTx(run: string, record: TxRecord): TxRecord {
  const file = join(run, TXS_FILE);
  const all = readTxLog(run);
  all.push(record);
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(all, null, 2)}\n`);
  renameSync(tmp, file);
  return record;
}

type TraceClient = Pick<PublicClient, 'call' | 'getTransaction' | 'request'>;

/** The revert data of a mined, reverted tx: anvil's callTracer output, else a replay at the parent block. */
async function minedRevertData(client: TraceClient, hash: Hash, block: bigint): Promise<Hex> {
  try {
    const request = client.request as unknown as (args: {
      method: string;
      params: unknown[];
    }) => Promise<{ output?: Hex }>;
    const trace = await request({
      method: 'debug_traceTransaction',
      params: [hash, { tracer: 'callTracer' }],
    });
    if (trace.output && isHex(trace.output)) return trace.output;
  } catch {
    // no tracer on this node: replay below
  }
  const tx = await client.getTransaction({ hash });
  try {
    await client.call({
      account: tx.from,
      to: tx.to,
      data: tx.input,
      value: tx.value,
      gas: tx.gas,
      blockNumber: block - 1n,
    });
  } catch (error) {
    return revertDataOf(error) ?? '0x';
  }
  return '0x';
}

export interface LogTxOptions {
  run: string;
  client: TraceClient & Pick<PublicClient, 'waitForTransactionReceipt'>;
  hash: Hash;
  /** What the tx was for: `fund USDC → A`, `B execute pay`. */
  label: string;
}

/** Wait for the receipt, append it to txs.json (revert decoded) and return it. Never throws on a revert. */
export async function logTx(opts: LogTxOptions): Promise<TransactionReceipt> {
  const receipt = await opts.client.waitForTransactionReceipt({ hash: opts.hash });
  const revert =
    receipt.status === 'reverted'
      ? decodeRevert(await minedRevertData(opts.client, opts.hash, receipt.blockNumber))
      : null;
  appendTx(opts.run, {
    label: opts.label,
    surface: currentSurface(),
    at: new Date().toISOString(),
    hash: opts.hash,
    from: receipt.from,
    to: receipt.to,
    status: receipt.status,
    block: receipt.blockNumber.toString(),
    gasUsed: receipt.gasUsed.toString(),
    effectiveGasPrice: receipt.effectiveGasPrice.toString(),
    type: receipt.type,
    revert,
    error: null,
  });
  return receipt;
}

export interface LogTxErrorOptions {
  run: string;
  label: string;
  error: unknown;
  from?: Address;
  to?: Address;
}

/** A send that failed before it had a hash: logged as `unsent`, its revert data decoded when it has any. */
export function logTxError(opts: LogTxErrorOptions): TxRecord {
  const data = revertDataOf(opts.error);
  const message =
    opts.error instanceof BaseError
      ? opts.error.shortMessage
      : opts.error instanceof Error
        ? opts.error.message
        : String(opts.error);
  return appendTx(opts.run, {
    label: opts.label,
    surface: currentSurface(),
    at: new Date().toISOString(),
    hash: null,
    from: opts.from ?? null,
    to: opts.to ?? null,
    status: 'unsent',
    block: null,
    gasUsed: null,
    effectiveGasPrice: null,
    type: null,
    revert: data === undefined ? null : decodeRevert(data),
    error: message,
  });
}

/**
 * Send through `send`, then log the receipt; a send that throws is logged as `unsent` and rethrown.
 * The one wrapper fixtures and surfaces put around every `writeContract` / `sendTransaction`.
 */
export async function sendLogged(
  opts: Omit<LogTxOptions, 'hash'> & { from?: Address; to?: Address },
  send: () => Promise<Hash>,
): Promise<TransactionReceipt> {
  let hash: Hash;
  try {
    hash = await send();
  } catch (error) {
    logTxError({
      run: opts.run,
      label: opts.label,
      error,
      ...(opts.from === undefined ? {} : { from: opts.from }),
      ...(opts.to === undefined ? {} : { to: opts.to }),
    });
    throw error;
  }
  return logTx({ run: opts.run, client: opts.client, hash, label: opts.label });
}
