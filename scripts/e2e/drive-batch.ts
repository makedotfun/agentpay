// A probe of x402 batch-settlement 2.30.0, driven in ONE process on a Base fork. No HTTP:
// the facilitator is `x402Facilitator` + the facilitator `BatchSettlementEvmScheme`, the payer is
// the client `BatchSettlementEvmScheme`, and the server `BatchSettlementEvmScheme` only emits the
// requirements' `extra` and runs the refund through its ChannelManager. FORK evidence only.
//
//   AGENTPAY_E2E_RUN=.tmp/drive-batch node scripts/e2e/drive-batch.ts [--out <dir>]
//
// Legs: A deposits 1 USDC gaslessly through ERC3009DepositCollector (AUTH submits) with voucher 1;
// vouchers 2–5 verify off-chain; AUTH claimWithSignature(voucher 5) then settle(TREASURY, USDC);
// B's type-4 delegates A to Calibur with a no-op batch; voucher 6 verifies through ERC-1271. Then
// two alternative exits from one snapshot: R) refundWithSignature of the remainder (with the
// x402 issue #3730 probe), reverted; W) initiateWithdraw in a Calibur batch C relays, AUTH claims
// voucher 6 in the delay, warp withdrawDelay, finalizeWithdraw. Every tx lands in <run>/txs.json,
// the custody verdict per branch in <run>/invariants.json, the transcript in
// <run>/drive-batch.json; --out copies those three (never keys.json).
//
// scripts/ has no node_modules: a resolve hook sends this file's bare specifiers to
// packages/serve's (viem, @x402/*) and `@agentpay/core` to its source, so no build is needed.
// Every non-builtin import is therefore dynamic, after the hook.
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const CORE_SRC = pathToFileURL(join(ROOT, 'packages/core/src/index.ts')).href;
const BARE_PARENT = pathToFileURL(join(ROOT, 'packages/serve/src/index.ts')).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@agentpay/core') return { url: CORE_SRC, shortCircuit: true };
    const bare = !/^(?:\.|\/|node:|file:)/.test(specifier);
    if (bare && context.parentURL === import.meta.url) {
      return nextResolve(specifier, { ...context, parentURL: BARE_PARENT });
    }
    return nextResolve(specifier, context);
  },
});

const {
  createWalletClient,
  decodeErrorResult,
  encodeFunctionData,
  erc20Abi,
  http,
  parseAbi,
  publicActions,
  zeroAddress,
} = await import('viem');
const { base } = await import('viem/chains');
const { x402Facilitator } = await import('@x402/core/facilitator');
const { toClientEvmSigner, toFacilitatorEvmSigner } = await import('@x402/evm');
const { batchSettlementABI, computeChannelId } = await import('@x402/evm/batch-settlement');
const { BatchSettlementEvmScheme: ClientScheme, InMemoryClientChannelStorage } = await import(
  '@x402/evm/batch-settlement/client'
);
const { BatchSettlementEvmScheme: FacilitatorScheme } = await import(
  '@x402/evm/batch-settlement/facilitator'
);
const { BatchSettlementEvmScheme: ServerScheme, InMemoryChannelStorage } = await import(
  '@x402/evm/batch-settlement/server'
);
const {
  ADDR,
  BASE,
  CALIBUR_ABI,
  CHANNEL_DEFAULTS,
  FORK_BLOCK,
  ROOT_KEY_HASH,
  caliburTypedData,
  encodeCaliburExecute,
  wrapSignature,
} = await import('@agentpay/core');
const { freshRoles } = await import('../../packages/e2e/src/fixtures/keys.ts');
const { fundEth, fundUsdc, revert, snapshot, warp } = await import(
  '../../packages/e2e/src/fixtures/fund.ts'
);
const { KNOWN_ERRORS, logTx, revertDataOf, sendLogged, TXS_FILE } = await import(
  '../../packages/e2e/src/fixtures/txlog.ts'
);
const { checkCustody } = await import('../../packages/e2e/src/invariants/custody.ts');
const { forkOrSkip } = await import('../../packages/e2e/src/lib/fork.ts');
const { runDir } = await import('../../packages/e2e/src/lib/run-dir.ts');
const { INVARIANTS_FILE } = await import('../../packages/e2e/src/lib/summary.ts');

type Address = `0x${string}`;
type Hex = `0x${string}`;

const BATCH_SETTLEMENT_ADDRESS = ADDR.X402_BATCH_SETTLEMENT;
const NETWORK = BASE.caip2 as `${string}:${string}`;
const PRICE = '$0.01';
const DEPOSIT = 1_000_000n;
const TRANSCRIPT_FILE = 'drive-batch.json';
const ERC1271_MAGIC = '0x1626ba7e';
const ERC1271_ABI = parseAbi([
  'function isValidSignature(bytes32 hash, bytes signature) view returns (bytes4)',
]);
// Calibur's CallFailed(bytes) wraps the target's own error. batchSettlementABI carries no error
// fragments, so the one this drive hits is named here (selector 0xf3965827).
const REVERT_ABI = [...KNOWN_ERRORS, ...parseAbi(['error WithdrawDelayNotElapsed()'])];

/** `CallFailed(WithdrawDelayNotElapsed())`-style name of a revert, nested wrappers unwrapped. */
function describeRevert(err: unknown): string {
  const name = (data: Hex): string => {
    try {
      const { errorName, args = [] } = decodeErrorResult({ abi: REVERT_ABI, data });
      const shown = args.map((a) =>
        errorName === 'CallFailed' && typeof a === 'string' ? name(a as Hex) : String(a),
      );
      return `${errorName}(${shown.join(', ')})`;
    } catch {
      return data;
    }
  };
  const data = revertDataOf(err);
  if (data) return name(data);
  return err instanceof Error ? err.message : String(err);
}

interface TxSummary {
  label: string;
  hash: Hex;
  from: Address;
  to: Address | null;
  status: 'success' | 'reverted';
  block: string;
  gasUsed: string;
  effectiveGasPrice: string;
  type: string;
}

interface LegRecord {
  id: string;
  title: string;
  ok: boolean;
  txs: TxSummary[];
  facts: Record<string, unknown>;
  error?: string;
}

interface Receipt {
  transactionHash: Hex;
  from: Address;
  to: Address | null;
  status: 'success' | 'reverted';
  blockNumber: bigint;
  gasUsed: bigint;
  effectiveGasPrice: bigint;
  type: string;
}

const outArg = process.argv.indexOf('--out');
const outDir = outArg > 0 ? resolve(process.argv[outArg + 1] ?? '') : null;
const run = runDir();
const transcript = {
  label: 'FORK',
  startedAt: new Date().toISOString(),
  finishedAt: null as string | null,
  node: process.version,
  forkBlock: FORK_BLOCK.toString(),
  network: NETWORK,
  packages: { '@x402/core': '2.30.0', '@x402/evm': '2.30.0' },
  constructors: {} as Record<string, string>,
  roles: {} as Record<string, Address>,
  supported: null as unknown,
  requirements: null as unknown,
  channel: null as unknown,
  legs: [] as LegRecord[],
  ok: false,
};

function json(value: unknown): unknown {
  return JSON.parse(
    JSON.stringify(value, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v)),
  );
}

function check(cond: boolean, what: string, facts?: Record<string, unknown>): void {
  if (!cond) throw new Error(`${what}${facts ? ` ${JSON.stringify(json(facts))}` : ''}`);
}

function summary(label: string, r: Receipt): TxSummary {
  return {
    label,
    hash: r.transactionHash,
    from: r.from,
    to: r.to,
    status: r.status,
    block: r.blockNumber.toString(),
    gasUsed: r.gasUsed.toString(),
    effectiveGasPrice: r.effectiveGasPrice.toString(),
    type: r.type,
  };
}

async function leg(id: string, title: string, body: (l: LegRecord) => Promise<void>) {
  const l: LegRecord = { id, title, ok: false, txs: [], facts: {} };
  transcript.legs.push(l);
  console.log(`\n== ${id}: ${title}`);
  try {
    await body(l);
    l.ok = true;
    console.log(`   ok${l.txs.length ? ` (${l.txs.map((t) => t.gasUsed).join(', ')} gas)` : ''}`);
  } catch (err) {
    l.error = err instanceof Error ? err.message : String(err);
    console.log(`   FAILED: ${l.error}`);
    throw err;
  }
}

function writeTranscript(): void {
  transcript.finishedAt = new Date().toISOString();
  writeFileSync(join(run, TRANSCRIPT_FILE), `${JSON.stringify(json(transcript), null, 2)}\n`);
  if (!outDir) return;
  mkdirSync(outDir, { recursive: true });
  for (const f of [TRANSCRIPT_FILE, TXS_FILE, INVARIANTS_FILE]) {
    if (existsSync(join(run, f))) copyFileSync(join(run, f), join(outDir, f));
  }
}

const fork = await forkOrSkip({ run });
// A skipped drive is no evidence: exit non-zero and leave --out untouched.
if (!fork) process.exit(2);

try {
  const client = fork.client;
  const ctx = { rpcUrl: fork.rpcUrl, client, run };
  const roles = await freshRoles({ run, client });
  for (const [name, account] of Object.entries(roles)) transcript.roles[name] = account.address;
  const { A, B, AUTH, C, TREASURY } = roles;
  const wallet = createWalletClient({ chain: base, transport: http(fork.rpcUrl) });

  const usdcOf = (who: Address) =>
    client.readContract({
      address: ADDR.USDC,
      abi: erc20Abi,
      functionName: 'balanceOf',
      args: [who],
    });
  const channelOf = async (channelId: Hex) => {
    const [balance, totalClaimed] = await client.readContract({
      address: BATCH_SETTLEMENT_ADDRESS,
      abi: batchSettlementABI,
      functionName: 'channels',
      args: [channelId],
    });
    const [withdrawAmount, withdrawInitiatedAt] = await client.readContract({
      address: BATCH_SETTLEMENT_ADDRESS,
      abi: batchSettlementABI,
      functionName: 'pendingWithdrawals',
      args: [channelId],
    });
    const refundNonce = await client.readContract({
      address: BATCH_SETTLEMENT_ADDRESS,
      abi: batchSettlementABI,
      functionName: 'refundNonce',
      args: [channelId],
    });
    return { balance, totalClaimed, withdrawAmount, withdrawInitiatedAt, refundNonce };
  };
  const receiverOf = async () => {
    const [totalClaimed, totalSettled] = await client.readContract({
      address: BATCH_SETTLEMENT_ADDRESS,
      abi: batchSettlementABI,
      functionName: 'receivers',
      args: [TREASURY.address, ADDR.USDC],
    });
    return { totalClaimed, totalSettled };
  };

  // Every tx the facilitator broadcasts, drained into txs.json after the call that sent it.
  const sent: Hex[] = [];
  const drain = async (l: LegRecord, label: string): Promise<Receipt[]> => {
    const receipts: Receipt[] = [];
    for (const hash of sent.splice(0)) {
      const r = (await logTx({ run, client, hash, label })) as Receipt;
      l.txs.push(summary(label, r));
      receipts.push(r);
    }
    return receipts;
  };
  const sendFrom = async (
    l: LegRecord,
    label: string,
    from: typeof A,
    to: Address,
    data: Hex,
    extra: Record<string, unknown> = {},
  ): Promise<Receipt> => {
    const r = (await sendLogged({ run, client, label, from: from.address, to }, () =>
      wallet.sendTransaction({ account: from, to, data, ...extra }),
    )) as Receipt;
    l.txs.push(summary(label, r));
    return r;
  };
  // A's Calibur batch, signed by A's root key, broadcast by `relayer` (any sender: executor 0).
  const caliburBatch = async (calls: Array<{ to: Address; value: bigint; data: Hex }>) => {
    const seq = await client.readContract({
      address: A.address,
      abi: CALIBUR_ABI,
      functionName: 'getSeq',
      args: [0n],
    });
    const head = await client.getBlock();
    const batch = {
      batchedCall: { calls, revertOnFailure: true as const },
      nonce: seq,
      keyHash: ROOT_KEY_HASH,
      executor: zeroAddress as Address,
      deadline: head.timestamp + 3_600n,
    };
    const sig = await A.signTypedData(caliburTypedData(A.address, batch));
    return { batch, data: encodeCaliburExecute(batch, wrapSignature(sig)) };
  };

  let requirements: Record<string, unknown> & { amount: string; extra: Record<string, unknown> };
  let channelConfig: Record<string, unknown> & { withdrawDelay: number };
  let channelId: Hex;
  const vouchers: Array<{ maxClaimableAmount: string; signature: Hex }> = [];
  const payloadOf = (payload: unknown) => ({ x402Version: 2, accepted: requirements, payload });

  // ---- wiring ---------------------------------------------------------------------------------
  const authWallet = createWalletClient({
    account: AUTH,
    chain: base,
    transport: http(fork.rpcUrl),
  }).extend(publicActions);
  const facilitatorSigner = toFacilitatorEvmSigner({
    address: AUTH.address,
    readContract: (args) => authWallet.readContract(args),
    verifyTypedData: (args) => authWallet.verifyTypedData(args),
    writeContract: async (args) => {
      const hash = await authWallet.writeContract(args);
      sent.push(hash);
      return hash;
    },
    sendTransaction: async (args) => {
      const hash = await authWallet.sendTransaction(args);
      sent.push(hash);
      return hash;
    },
    waitForTransactionReceipt: (args) => authWallet.waitForTransactionReceipt(args),
    getCode: (args) => authWallet.getCode(args),
  });
  const facilitatorScheme = new FacilitatorScheme(facilitatorSigner, AUTH);
  const facilitator = new x402Facilitator().register([NETWORK], facilitatorScheme);
  const serverStorage = new InMemoryChannelStorage();
  const server = new ServerScheme(TREASURY.address, {
    storage: serverStorage,
    receiverAuthorizerSigner: AUTH,
    withdrawDelay: CHANNEL_DEFAULTS.withdrawDelay,
  });
  const clientStorage = new InMemoryClientChannelStorage();
  const payer = new ClientScheme(toClientEvmSigner(A, client), {
    storage: clientStorage,
    // 0x0 makes the contract and the facilitator check vouchers against `payer` itself through
    // SignatureChecker / ERC-1271, so they stay valid once A carries Calibur code.
    payerAuthorizer: zeroAddress,
    depositStrategy: () => DEPOSIT.toString(),
  });
  transcript.constructors = {
    facilitator: `${x402Facilitator.name} from @x402/core/facilitator`,
    facilitatorScheme: `${FacilitatorScheme.name}(signer, authorizerSigner) from @x402/evm/batch-settlement/facilitator`,
    clientScheme: `${ClientScheme.name}(signer, options) from @x402/evm/batch-settlement/client`,
    serverScheme: `${ServerScheme.name}(receiver, config) from @x402/evm/batch-settlement/server`,
    signers: `${toFacilitatorEvmSigner.name}, ${toClientEvmSigner.name} from @x402/evm`,
    schemeIds: [facilitatorScheme.scheme, payer.scheme, server.scheme].join(' / '),
  };

  // A pays no gas: only B, AUTH and C hold ETH. A holds exactly the 1 USDC it deposits.
  await fundEth(ctx, roles, 'B');
  await fundEth(ctx, roles, 'AUTH');
  await fundEth(ctx, roles, 'C');
  await fundUsdc(ctx, A.address, DEPOSIT);
  // checkCustody reads these balances at every block with 8 calls in flight; a slot anvil has not
  // pulled from the upstream yet can stall past viem's 15 s timeout (seen once), so pull each now.
  for (const who of [A, AUTH, TREASURY, roles.FEE]) {
    for (const token of [ADDR.USDC, ADDR.WETH]) {
      await client.readContract({
        address: token,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [who.address],
      });
    }
  }

  await leg('requirements', 'server scheme emits the requirements extra', async (l) => {
    const supported = await facilitator.getSupported();
    transcript.supported = json(supported);
    const kind = supported.kinds.find(
      (k: { scheme: string; network: string }) =>
        k.scheme === 'batch-settlement' && k.network === NETWORK,
    );
    check(kind !== undefined, 'facilitator advertises no batch-settlement kind', { supported });
    const price = await server.parsePrice(PRICE, NETWORK);
    const baseRequirements = {
      scheme: 'batch-settlement',
      network: NETWORK,
      asset: price.asset,
      amount: price.amount,
      payTo: TREASURY.address,
      maxTimeoutSeconds: 300,
      extra: price.extra ?? {},
    };
    requirements = await server.enhancePaymentRequirements(baseRequirements, kind, []);
    transcript.requirements = json(requirements);
    l.facts.parsePrice = json(price);
    l.facts.extra = json(requirements.extra);
    check(requirements.extra.receiverAuthorizer === AUTH.address, 'receiverAuthorizer is not AUTH');
  });

  await leg('deposit', 'A deposits 1 USDC via ERC3009DepositCollector, AUTH submits', async (l) => {
    const created = await payer.createPaymentPayload(2, requirements);
    const payload = payloadOf(created.payload);
    const p = created.payload as {
      type: string;
      channelConfig: typeof channelConfig;
      voucher: { channelId: Hex; maxClaimableAmount: string; signature: Hex };
      deposit: { amount: string; authorization: unknown };
    };
    check(p.type === 'deposit', `first payload is ${p.type}, not deposit`);
    channelConfig = p.channelConfig;
    channelId = computeChannelId(channelConfig, NETWORK);
    check(channelId === p.voucher.channelId, 'computeChannelId disagrees with the payload');
    transcript.channel = json({ channelId, channelConfig });
    vouchers.push(p.voucher);
    l.facts.payloadShape = json({
      type: p.type,
      depositAmount: p.deposit.amount,
      authorization: p.deposit.authorization,
      voucher: { maxClaimableAmount: p.voucher.maxClaimableAmount },
    });
    const verified = await facilitator.verify(payload, requirements);
    l.facts.verify = json(verified);
    check(verified.isValid === true, 'deposit verify failed', verified);
    const settled = await facilitator.settle(payload, requirements);
    l.facts.settle = json(settled);
    const [r] = await drain(l, 'deposit 1 USDC + voucher 1 (ERC3009DepositCollector, AUTH)');
    check(settled.success === true && r?.status === 'success', 'deposit settle failed', settled);
    // The resource server would answer with chargedAmount; in-process the payer hears it here.
    await payer.schemeHooks.onPaymentResponse({
      paymentPayload: payload,
      requirements,
      settleResponse: {
        ...settled,
        extra: { ...settled.extra, chargedAmount: requirements.amount },
      },
    });
    const ch = await channelOf(channelId);
    l.facts.onchain = json({
      ...ch,
      usdcA: await usdcOf(A.address),
      ethA: await client.getBalance({ address: A.address }),
    });
    check(ch.balance === DEPOSIT, 'channel balance is not the deposit', ch);
    check((await client.getBalance({ address: A.address })) === 0n, 'A holds ETH');
  });

  await leg('vouchers', 'vouchers 2–5 (cumulative) verify off-chain', async (l) => {
    const head = await client.getBlockNumber({ cacheTime: 0 });
    const verifies: unknown[] = [];
    for (let i = 2; i <= 5; i++) {
      const created = await payer.createPaymentPayload(2, requirements);
      const p = created.payload as { type: string; voucher: (typeof vouchers)[number] };
      check(p.type === 'voucher', `payload ${i} is ${p.type}, not voucher`);
      const payload = payloadOf(created.payload);
      const verified = await facilitator.verify(payload, requirements);
      check(verified.isValid === true, `voucher ${i} verify failed`, verified);
      vouchers.push(p.voucher);
      verifies.push({ i, maxClaimableAmount: p.voucher.maxClaimableAmount, extra: verified.extra });
      await payer.schemeHooks.onPaymentResponse({
        paymentPayload: payload,
        requirements,
        settleResponse: {
          success: true,
          transaction: '',
          network: NETWORK,
          extra: { chargedAmount: requirements.amount },
        },
      });
    }
    l.facts.verifies = json(verifies);
    l.facts.cumulative = vouchers.map((v) => v.maxClaimableAmount);
    check(
      (await client.getBlockNumber({ cacheTime: 0 })) === head,
      'a voucher verify mined a block',
    );
    check(vouchers[4]?.maxClaimableAmount === '50000', 'voucher 5 is not 50000');
  });

  const claimOf = (v: (typeof vouchers)[number]) => ({
    voucher: { channel: channelConfig, maxClaimableAmount: v.maxClaimableAmount },
    signature: v.signature,
    totalClaimed: v.maxClaimableAmount,
  });

  await leg('claim', 'AUTH claimWithSignature(voucher 5)', async (l) => {
    const v5 = vouchers[4];
    check(v5 !== undefined, 'no voucher 5');
    const settled = await facilitator.settle(
      payloadOf({ type: 'claim', claims: [claimOf(v5 as (typeof vouchers)[number])] }),
      requirements,
    );
    l.facts.settle = json(settled);
    const [r] = await drain(l, 'claimWithSignature voucher 5 = 50000 (AUTH)');
    check(settled.success === true && r?.status === 'success', 'claim failed', settled);
    const ch = await channelOf(channelId);
    l.facts.onchain = json({ channel: ch, receiver: await receiverOf() });
    check(ch.totalClaimed === 50_000n, 'totalClaimed is not 50000', ch);
  });

  await leg('settle', 'AUTH settle(TREASURY, USDC)', async (l) => {
    const settled = await facilitator.settle(
      payloadOf({ type: 'settle', receiver: TREASURY.address, token: ADDR.USDC }),
      requirements,
    );
    l.facts.settle = json(settled);
    const [r] = await drain(l, 'settle(TREASURY, USDC) (AUTH)');
    check(settled.success === true && r?.status === 'success', 'settle failed', settled);
    const treasury = await usdcOf(TREASURY.address);
    l.facts.onchain = json({ treasuryUsdc: treasury, receiver: await receiverOf() });
    check(treasury === 50_000n, 'TREASURY did not receive 50000', { treasury });
  });

  await leg('delegate', 'B type-4: A → Calibur with a no-op batch', async (l) => {
    const nonce = await client.getTransactionCount({ address: A.address });
    const authorization = await wallet.signAuthorization({
      account: A,
      contractAddress: ADDR.CALIBUR,
      chainId: BASE.id,
      nonce,
    });
    const head = await client.getBlock();
    const batch = {
      batchedCall: { calls: [], revertOnFailure: true as const },
      nonce: 0n,
      keyHash: ROOT_KEY_HASH,
      executor: B.address,
      deadline: head.timestamp + 3_600n,
    };
    const sig = await A.signTypedData(caliburTypedData(A.address, batch));
    const r = await sendFrom(
      l,
      'type-4 A → Calibur + no-op execute (B)',
      B,
      A.address,
      encodeCaliburExecute(batch, wrapSignature(sig)),
      { authorizationList: [authorization], gas: 300_000n },
    );
    check(r.status === 'success', 'delegation tx reverted');
    const code = await client.getCode({ address: A.address });
    const seq = await client.readContract({
      address: A.address,
      abi: CALIBUR_ABI,
      functionName: 'getSeq',
      args: [0n],
    });
    l.facts.code = code;
    l.facts.seqAfter = seq.toString();
    check(
      code?.toLowerCase() === `0xef0100${ADDR.CALIBUR.slice(2)}`.toLowerCase(),
      'A code is not the Calibur designator',
      { code },
    );
    check((await client.getBalance({ address: A.address })) === 0n, 'A holds ETH');
  });

  await leg('voucher6-1271', 'voucher 6 verifies through the ERC-1271 path', async (l) => {
    const created = await payer.createPaymentPayload(2, requirements);
    const p = created.payload as { type: string; voucher: (typeof vouchers)[number] };
    check(p.type === 'voucher', `payload 6 is ${p.type}, not voucher`);
    const payload = payloadOf(created.payload);
    const verified = await facilitator.verify(payload, requirements);
    l.facts.verify = json(verified);
    check(verified.isValid === true, 'voucher 6 verify failed', verified);
    vouchers.push(p.voucher);
    const digest = await client.readContract({
      address: BATCH_SETTLEMENT_ADDRESS,
      abi: batchSettlementABI,
      functionName: 'getVoucherDigest',
      args: [channelId, BigInt(p.voucher.maxClaimableAmount)],
    });
    const magic = await client.readContract({
      address: A.address,
      abi: ERC1271_ABI,
      functionName: 'isValidSignature',
      args: [digest, p.voucher.signature],
    });
    l.facts.erc1271 = { digest, magic, signatureBytes: (p.voucher.signature.length - 2) / 2 };
    check(magic === ERC1271_MAGIC, 'A.isValidSignature did not return the magic value', { magic });
    check(p.voucher.maxClaimableAmount === '60000', 'voucher 6 is not 60000');
    await payer.schemeHooks.onPaymentResponse({
      paymentPayload: payload,
      requirements,
      settleResponse: {
        success: true,
        transaction: '',
        network: NETWORK,
        extra: { chargedAmount: requirements.amount },
      },
    });
    // What the server's onAfterVerify/onAfterSettle hooks would have stored for this channel.
    const ex = (verified.extra ?? {}) as Record<string, unknown>;
    const now = Date.now();
    await serverStorage.updateChannel(channelId, () => ({
      channelId,
      channelConfig,
      chargedCumulativeAmount: p.voucher.maxClaimableAmount,
      signedMaxClaimable: p.voucher.maxClaimableAmount,
      signature: p.voucher.signature,
      balance: String(ex.balance),
      totalClaimed: String(ex.totalClaimed),
      withdrawRequestedAt: Number(ex.withdrawRequestedAt ?? 0),
      refundNonce: Number(ex.refundNonce ?? 0),
      onchainSyncedAt: now,
      lastRequestTimestamp: now,
    }));
  });

  // ---- two alternative exits from one state ---------------------------------------------------
  const snap = await snapshot(ctx);
  const snapBlock = await client.getBlockNumber({ cacheTime: 0 });
  transcript.channel = json({ ...(transcript.channel as object), snapshotBlock: snapBlock });

  await leg(
    'R-refund',
    'branch R: refundWithSignature of the remainder (ChannelManager)',
    async (l) => {
      const manager = server.createChannelManager(facilitator, NETWORK, ADDR.USDC);
      const usdcBefore = await usdcOf(A.address);
      const results = await manager.refund();
      l.facts.results = json(results);
      const [r] = await drain(
        l,
        'multicall[claimWithSignature v6, refundWithSignature 940000] (AUTH)',
      );
      check(results.length === 1 && r?.status === 'success', 'refund did not land', { results });
      const refunded = (await usdcOf(A.address)) - usdcBefore;
      const ch = await channelOf(channelId);
      const receiver = await receiverOf();
      l.facts.onchain = json({ refundedToA: refunded, channel: ch, receiver });
      check(refunded === DEPOSIT - 60_000n, 'A was not refunded the remainder', { refunded });

      // #3730: the refund's claim leaves 10000 claimed but unsettled, and refundChannel never sets
      // pendingSettle, so the auto settle job finds nothing to do.
      const pendingSettle = (manager as unknown as { pendingSettle: boolean }).pendingSettle;
      const settles: unknown[] = [];
      const errors: unknown[] = [];
      manager.start({
        settleIntervalSecs: 1,
        onSettle: (s: unknown) => settles.push(s),
        onError: (e: unknown) => errors.push(String(e)),
      });
      await sleep(3_500);
      await manager.stop();
      const after = await receiverOf();
      l.facts.issue3730 = json({
        pendingSettleAfterRefund: pendingSettle,
        autoSettleRuns: settles.length,
        autoSettleErrors: errors,
        unsettled: after.totalClaimed - after.totalSettled,
      });
      check(
        pendingSettle === false &&
          settles.length === 0 &&
          after.totalClaimed - after.totalSettled === 10_000n,
        '#3730 did not reproduce',
        { pendingSettle, settles, after },
      );

      // Workaround: an explicit settle (the watchdog).
      const watchdog = await manager.settle();
      const [w] = await drain(l, 'watchdog settle(TREASURY, USDC) after refund (AUTH)');
      check(w?.status === 'success', 'watchdog settle failed', { watchdog });
      const treasury = await usdcOf(TREASURY.address);
      l.facts.watchdog = json({
        result: watchdog,
        treasuryUsdc: treasury,
        receiver: await receiverOf(),
        channel: await channelOf(channelId),
      });
      check(treasury === 60_000n, 'TREASURY does not hold 60000 after the watchdog', { treasury });

      // The payer's local record never hears of a server-initiated refund.
      const stale = await payer.createPaymentPayload(2, requirements);
      const staleVerify = await facilitator.verify(payloadOf(stale.payload), requirements);
      l.facts.staleClientAfterRefund = json({
        clientRecord: await clientStorage.get(channelId.toLowerCase()),
        payloadType: (stale.payload as { type: string }).type,
        maxClaimableAmount: (stale.payload as { voucher?: { maxClaimableAmount: string } }).voucher
          ?.maxClaimableAmount,
        verify: staleVerify,
      });

      const head = await client.getBlockNumber({ cacheTime: 0 });
      const custody = await checkCustody({
        client,
        run,
        roles,
        from: FORK_BLOCK + 1n,
        to: head,
        surface: 'drive-batch-refund',
      });
      l.facts.custody = json({
        ok: custody.ok,
        blocks: custody.blocks,
        violations: custody.violations,
      });
      check(custody.ok, 'custody violated on branch R', { violations: custody.violations });
    },
  );

  await revert(ctx, snap);

  await leg(
    'W-withdraw',
    'branch W: initiateWithdraw via Calibur (C), claim, warp, finalize',
    async (l) => {
      const start = await channelOf(channelId);
      check(
        start.balance === DEPOSIT && start.totalClaimed === 50_000n,
        'revert did not restore the snapshot',
        start,
      );
      const available = start.balance - start.totalClaimed;
      const initiate = await caliburBatch([
        {
          to: BATCH_SETTLEMENT_ADDRESS,
          value: 0n,
          data: encodeFunctionData({
            abi: batchSettlementABI,
            functionName: 'initiateWithdraw',
            args: [channelConfig, available],
          }),
        },
      ]);
      const ri = await sendFrom(
        l,
        `Calibur[initiateWithdraw ${available}] (C)`,
        C,
        A.address,
        initiate.data,
      );
      check(ri.status === 'success', 'initiateWithdraw reverted');
      const pending = await channelOf(channelId);
      l.facts.afterInitiate = json(pending);

      // Does the facilitator still accept a fresh voucher once a withdraw is pending? (no charge)
      const during = await payer.createPaymentPayload(2, requirements);
      const duringVerify = await facilitator.verify(payloadOf(during.payload), requirements);
      l.facts.voucherDuringWithdraw = json({
        maxClaimableAmount: (during.payload as { voucher?: { maxClaimableAmount: string } }).voucher
          ?.maxClaimableAmount,
        verify: duringVerify,
      });

      // finalize before the delay: simulate only, to show the contract refuses.
      const early = await caliburBatch([
        {
          to: BATCH_SETTLEMENT_ADDRESS,
          value: 0n,
          data: encodeFunctionData({
            abi: batchSettlementABI,
            functionName: 'finalizeWithdraw',
            args: [channelConfig],
          }),
        },
      ]);
      try {
        await client.call({ account: C.address, to: A.address, data: early.data });
        l.facts.earlyFinalize = 'simulation succeeded (delay NOT enforced)';
      } catch (err) {
        l.facts.earlyFinalize = `reverts ${describeRevert(err)}`;
      }

      // The payee's withdraw watcher claims the outstanding voucher inside the delay.
      const v6 = vouchers[5];
      check(v6 !== undefined, 'no voucher 6');
      const claimed = await facilitator.settle(
        payloadOf({ type: 'claim', claims: [claimOf(v6 as (typeof vouchers)[number])] }),
        requirements,
      );
      const [rc] = await drain(l, 'claimWithSignature voucher 6 inside the withdraw delay (AUTH)');
      check(claimed.success === true && rc?.status === 'success', 'watcher claim failed', claimed);

      const warpedTo = await warp(ctx, channelConfig.withdrawDelay);
      l.facts.warp = { seconds: channelConfig.withdrawDelay, blockTimestamp: warpedTo.toString() };
      const usdcBefore = await usdcOf(A.address);
      const finalize = await caliburBatch([
        {
          to: BATCH_SETTLEMENT_ADDRESS,
          value: 0n,
          data: encodeFunctionData({
            abi: batchSettlementABI,
            functionName: 'finalizeWithdraw',
            args: [channelConfig],
          }),
        },
      ]);
      const rf = await sendFrom(l, 'Calibur[finalizeWithdraw] (C)', C, A.address, finalize.data);
      check(rf.status === 'success', 'finalizeWithdraw reverted');
      const withdrawn = (await usdcOf(A.address)) - usdcBefore;
      l.facts.afterFinalize = json({
        withdrawnToA: withdrawn,
        channel: await channelOf(channelId),
      });
      check(withdrawn === DEPOSIT - 60_000n, 'finalize did not pay A the unclaimed remainder', {
        withdrawn,
      });

      const settled = await facilitator.settle(
        payloadOf({ type: 'settle', receiver: TREASURY.address, token: ADDR.USDC }),
        requirements,
      );
      const [rs] = await drain(l, 'settle(TREASURY, USDC) after the watcher claim (AUTH)');
      check(settled.success === true && rs?.status === 'success', 'settle failed', settled);
      const treasury = await usdcOf(TREASURY.address);
      l.facts.final = json({
        treasuryUsdc: treasury,
        usdcA: await usdcOf(A.address),
        ethA: await client.getBalance({ address: A.address }),
        receiver: await receiverOf(),
        channel: await channelOf(channelId),
      });
      check(treasury === 60_000n, 'TREASURY does not hold 60000', { treasury });

      const head = await client.getBlockNumber({ cacheTime: 0 });
      const custody = await checkCustody({
        client,
        run,
        roles,
        from: FORK_BLOCK + 1n,
        to: head,
        surface: 'drive-batch-withdraw',
      });
      l.facts.custody = json({
        ok: custody.ok,
        blocks: custody.blocks,
        violations: custody.violations,
      });
      check(custody.ok, 'custody violated on branch W', { violations: custody.violations });
    },
  );

  transcript.ok = transcript.legs.every((l) => l.ok);
} catch (err) {
  process.exitCode = 1;
  if (!transcript.legs.some((l) => l.error)) {
    console.error(err);
    transcript.legs.push({
      id: 'setup',
      title: 'outside a leg',
      ok: false,
      txs: [],
      facts: {},
      error: err instanceof Error ? err.message : String(err),
    });
  }
} finally {
  writeTranscript();
  await fork.stop();
  console.log(
    `\ntranscript: ${join(run, TRANSCRIPT_FILE)}${outDir ? ` (copied to ${outDir})` : ''}`,
  );
}
