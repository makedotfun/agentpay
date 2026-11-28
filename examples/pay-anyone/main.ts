// Pay any agentpay payee exactly AMOUNT_USDC, sold from the payer's WETH in one transaction that
// the payee's own relayer submits. The payer signs typed data and needs no ETH.
import { FileStore, fromViemAccount, pay } from '@agentpay/sdk';
import { createPublicClient, type Hex, http, parseEther, parseUnits } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { base } from 'viem/chains';

function env(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === '') throw new Error(`${name} is not set`);
  return value;
}

const account = privateKeyToAccount(env('AGENTPAY_PRIVATE_KEY') as Hex);
const receipt = await pay({
  client: createPublicClient({ chain: base, transport: http(env('AGENTPAY_BASE_RPC_URL')) }),
  signer: fromViemAccount(account),
  // The payee's origin: its /.well-known/agentpay.json names the receiver, executor and endpoint.
  payee: env('PAYEE_URL'),
  // Exactly this much USDC reaches the receiver. sellToken defaults to WETH on Base.
  amount: parseUnits(env('AMOUNT_USDC'), 6),
  // BUDGET_EXCEEDED before anything is signed when the quote needs more WETH than this.
  maxSellAmount: parseEther(env('MAX_SELL_WETH')),
  // Same PAYMENT_ID ([A-Za-z0-9_-]{16,128}) on a re-run: the receipt back, never a second payment.
  paymentId: process.env.PAYMENT_ID,
  store: new FileStore({ address: account.address }),
});
console.log(JSON.stringify(receipt, (_key, v) => (typeof v === 'bigint' ? `${v}` : v)));
