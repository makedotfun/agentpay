// The `cdp` surface retires the signEvmHash risk (rule 7): a CDP server account, whose key never
// leaves CDP, signs through `cdp.evm.signHash` only. The 7702 authorization fromCdpAccount builds
// from that raw-hash signature is submitted on the fork by payee B, who pays the gas; the account's
// code becomes 0xef0100‖CALIBUR. Then a 1 USDC pay() it signs the same way lands at B. The account
// is funded on the fork only and never receives real funds. Skips without CDP credentials.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  ADDR,
  type AgentpayWellKnown,
  type Authorization7702,
  encodeCaliburExecute,
  fromWire,
  type RelayReceipt,
  RelayReceiptSchema,
  SignedPaymentSchema,
  toWire,
} from '@agentpay/core';
import {
  type Address,
  createTestClient,
  createWalletClient,
  erc20Abi,
  type Hex,
  http,
  isAddressEqual,
  parseEther,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';
import { ensureDelegation } from '../../../sdk/src/delegate.ts';
import { pay } from '../../../sdk/src/pay.ts';
import { CDP_SDK_VERSION, createCdpClient, fromCdpAccount } from '../../../sdk/src/signers/cdp.ts';
import type { AgentSigner } from '../../../sdk/src/signers/types.ts';
import { type Fork, forkOrSkip } from '../lib/fork.ts';
import { runDir } from '../lib/run-dir.ts';

const NO_CREDS = 'CDP_API_KEY_ID unset (optional; retires the signEvmHash risk)';
const CDP_SECRETS = ['CDP_API_KEY_SECRET', 'CDP_WALLET_SECRET'] as const;
/** One named account per CDP project, reused across runs: its state on the fork is FORK_BLOCK's. */
const CDP_ACCOUNT_NAME = 'agentpay-e2e-fork';
/** A WETH holder at FORK_BLOCK, impersonated to fund the payer (the fixtures' own WETH holder). */
const WETH_HOLDER: Address = '0xcDAC0d6c6C59727a65F871236188350531885C43';
const PAYER_WETH = parseEther('0.01');
const ONE_USDC = 1_000_000n;
const PAY_ENDPOINT = '/agentpay/v1/pay';
const DELEGATED_CODE = `0xef0100${ADDR.CALIBUR.slice(2)}`.toLowerCase();

/** Sends a tx from B's key, B paying the gas. */
type SendFromB = (to: Address, data: Hex) => Promise<Hex>;

interface Payee {
  url: string;
  /** Why the last POST was not settled; pay() only sees the status. */
  lastError(): string | null;
  close(): Promise<void>;
}

/**
 * Payee B as far as pay() needs it: POST <payEndpoint> executes the signed Calibur batch on the
 * already-delegated payer, B as executor and tx sender, and answers the RelayReceipt with what B
 * actually received.
 */
async function startPayee(b: Address, sendFromB: SendFromB, fork: Fork): Promise<Payee> {
  let lastError: string | null = null;
  const settle = async (body: unknown): Promise<RelayReceipt> => {
    const payment = fromWire(SignedPaymentSchema, body);
    if (!isAddressEqual(payment.batch.executor, b)) {
      throw new Error(`batch executor ${payment.batch.executor} is not payee B ${b}`);
    }
    if (!isAddressEqual(payment.intent.receiver, b)) {
      throw new Error(`intent receiver ${payment.intent.receiver} is not payee B ${b}`);
    }
    if (payment.authorization) {
      throw new Error(
        'the payment carries a 7702 authorization: ensureDelegation missed the Calibur code',
      );
    }
    const usdc = (): Promise<bigint> =>
      fork.client.readContract({
        address: payment.intent.buyToken,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [b],
      });
    const before = await usdc();
    const txHash = await sendFromB(
      payment.intent.payer,
      encodeCaliburExecute(payment.batch, payment.signature),
    );
    const receipt = await fork.client.waitForTransactionReceipt({ hash: txHash });
    if (receipt.status !== 'success') throw new Error(`Calibur execute ${txHash} reverted`);
    return {
      paymentId: payment.paymentId,
      status: 'settled',
      txHash,
      blockNumber: receipt.blockNumber,
      received: (await usdc()) - before,
      gasUsed: receipt.gasUsed,
    };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const reply = (status: number, json: unknown): void => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify(json));
    };
    if (req.method !== 'POST' || req.url !== PAY_ENDPOINT) {
      reply(404, { detail: `${req.method} ${req.url} not served` });
      return;
    }
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk as Buffer);
      const receipt = await settle(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      lastError = null;
      reply(200, toWire(RelayReceiptSchema, receipt));
    } catch (err) {
      lastError = err instanceof Error ? err.message : String(err);
      reply(500, { detail: lastError });
    }
  };

  const server = createServer((req, res) => void handle(req, res));
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}`,
    lastError: () => lastError,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      }),
  };
}

/** JSON with bigints as decimal strings. */
function json(value: unknown): string {
  return `${JSON.stringify(value, (_k, v) => (typeof v === 'bigint' ? v.toString() : v), 2)}\n`;
}

if (!process.env.CDP_API_KEY_ID) {
  console.log(`SKIP: ${NO_CREDS}`);
} else {
  const run = runDir();
  let fork: Fork | null = null;
  let launchError: unknown = null;
  try {
    fork = await forkOrSkip({ run });
  } catch (err) {
    launchError = err;
  }

  if (launchError) {
    // `#` would come out TAP-escaped in the name the orchestrator quotes
    const message = (
      launchError instanceof Error ? launchError.message : String(launchError)
    ).replaceAll('#', '');
    test(`fork launch: ${message}`, () => {
      throw launchError;
    });
  } else if (fork) {
    const f = fork;
    const transport = http(f.rpcUrl);
    const anvil = createTestClient({ mode: 'anvil', chain: base, transport });
    const holderWallet = createWalletClient({ chain: base, transport });
    const b = privateKeyToAccount(generatePrivateKey());
    const bWallet = createWalletClient({ account: b, chain: base, transport });
    const sendFromB: SendFromB = (to, data) =>
      bWallet.sendTransaction({ to, data, gas: 2_000_000n });
    const record: {
      cdpSdk: string;
      account?: Address;
      payeeB: Address;
      authorization?: Authorization7702;
      delegationTx?: Hex;
      receipt?: RelayReceipt;
    } = { cdpSdk: CDP_SDK_VERSION, payeeB: b.address };
    let payee: Payee | null = null;
    let signer: AgentSigner | null = null;
    let delegated = false;

    after(async () => {
      writeFileSync(join(run, 'cdp.json'), json(record));
      await payee?.close();
      await f.stop();
    });

    const ethOf = (address: Address): Promise<bigint> => f.client.getBalance({ address });

    test(`CDP server account "${CDP_ACCOUNT_NAME}" (@coinbase/cdp-sdk ${CDP_SDK_VERSION}) has no code, nonce 0 and 0 ETH at FORK_BLOCK`, async () => {
      const unset = CDP_SECRETS.filter((k) => !process.env[k]);
      assert.deepEqual(unset, [], `CDP_API_KEY_ID is set but ${unset.join(', ')} is not`);
      const cdp = await createCdpClient();
      const account = await cdp.evm.getOrCreateAccount({ name: CDP_ACCOUNT_NAME });
      record.account = account.address;
      signer = fromCdpAccount(cdp, account.address);
      assert.equal(await f.client.getCode({ address: account.address }), undefined);
      assert.equal(await f.client.getTransactionCount({ address: account.address }), 0);
      assert.equal(await ethOf(account.address), 0n);
    });

    test('a 7702 authorization fromCdpAccount builds with cdp.evm.signHash delegates the account to Calibur; B pays the gas', async () => {
      assert.ok(signer, 'needs the CDP account from the previous test');
      const payer = signer.address;
      const auth = await ensureDelegation(f.client, signer);
      assert.ok(auth, 'ensureDelegation signed nothing for a payer with no code');
      record.authorization = auth;
      assert.equal(auth.chainId, base.id);
      assert.ok(isAddressEqual(auth.address, ADDR.CALIBUR), `delegate ${auth.address}`);
      assert.equal(auth.nonce, 0);

      await anvil.setBalance({ address: b.address, value: parseEther('1') });
      const bEthBefore = await ethOf(b.address);
      const hash = await bWallet.sendTransaction({
        to: b.address,
        value: 0n,
        authorizationList: [auth],
        gas: 200_000n,
      });
      record.delegationTx = hash;
      const receipt = await f.client.waitForTransactionReceipt({ hash });
      assert.equal(receipt.status, 'success');
      assert.equal(receipt.type, 'eip7702');
      assert.ok(isAddressEqual(receipt.from, b.address), `sent by ${receipt.from}, not B`);

      assert.equal((await f.client.getCode({ address: payer }))?.toLowerCase(), DELEGATED_CODE);
      assert.equal(await ethOf(payer), 0n);
      assert.ok((await ethOf(b.address)) < bEthBefore, 'B paid no gas');
      delegated = true;
    });

    test('a 1 USDC pay() signed by cdp.evm.signHash lands at payee B; the payer holds 0 ETH throughout', async () => {
      assert.ok(signer && delegated, 'needs the delegated CDP account from the previous tests');
      const payer = signer.address;

      const holderWeth = await f.client.readContract({
        address: ADDR.WETH,
        abi: erc20Abi,
        functionName: 'balanceOf',
        args: [WETH_HOLDER],
      });
      assert.ok(holderWeth >= PAYER_WETH, `WETH holder ${WETH_HOLDER} has only ${holderWeth}`);
      await anvil.impersonateAccount({ address: WETH_HOLDER });
      await anvil.setBalance({ address: WETH_HOLDER, value: parseEther('1') });
      const funding = await holderWallet.writeContract({
        account: WETH_HOLDER,
        address: ADDR.WETH,
        abi: erc20Abi,
        functionName: 'transfer',
        args: [payer, PAYER_WETH],
      });
      assert.equal((await f.client.waitForTransactionReceipt({ hash: funding })).status, 'success');
      await anvil.stopImpersonatingAccount({ address: WETH_HOLDER });
      assert.equal(await ethOf(payer), 0n);

      payee = await startPayee(b.address, sendFromB, f);
      const wellKnown: AgentpayWellKnown = {
        v: 1,
        chainId: base.id,
        receiver: b.address,
        executor: b.address,
        schemes: ['agentpay-swap'],
        payEndpoint: PAY_ENDPOINT,
        delegate: ADDR.CALIBUR,
        relayThirdParty: false,
      };
      const usdcOfB = (): Promise<bigint> =>
        f.client.readContract({
          address: ADDR.USDC,
          abi: erc20Abi,
          functionName: 'balanceOf',
          args: [b.address],
        });
      const usdcBefore = await usdcOfB();

      const p = payee;
      const receipt = await pay({
        client: f.client,
        signer,
        payee: wellKnown,
        payeeUrl: p.url,
        amount: ONE_USDC,
        maxSends: 1,
      }).catch((err: unknown) => {
        const why = p.lastError();
        throw why ? new Error(`${(err as Error).message}: payee B: ${why}`, { cause: err }) : err;
      });
      record.receipt = receipt;

      assert.equal(receipt.received, ONE_USDC);
      assert.equal((await usdcOfB()) - usdcBefore, ONE_USDC);
      const tx = await f.client.getTransactionReceipt({ hash: receipt.txHash });
      assert.equal(tx.status, 'success');
      assert.ok(isAddressEqual(tx.from, b.address), `sent by ${tx.from}, not B`);
      assert.ok(tx.to && isAddressEqual(tx.to, payer), `sent to ${tx.to}, not the payer`);
      assert.equal(await ethOf(payer), 0n);
    });
  }
}
