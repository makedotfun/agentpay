import { SOLANA_MAINNET, USDC_MINT_MAINNET } from '@agentpay/solana/contract';
import { describe, expect, it } from 'vitest';
import { opFieldsOf, outcomeOf } from './telemetry.ts';

/**
 * A relayed send is counted by what the wallet itself knows. The relay's `settled` is its receipt,
 * and the wallet read no chain: it counts as `submitted`, as a payment the payee took does, and the
 * signature its receipt names is recorded as `txid` in the relay's word. A relayed send still
 * pending records none: its line carries the wallet's own slot, not the transaction's id. A send
 * the wallet paid for and sent itself is `confirmed` once it read the landing, its own signature
 * the id.
 */

const SIGNATURE = '5'.repeat(88);
const RELAY_FEE_PAYER = '11111111111111111111111111111114';

/** A send's answer line: relayed through `relay` (or sent by the wallet itself), at `status`. */
function sendLine(status: string, relay: string | null) {
  return {
    ok: true,
    status,
    chain: SOLANA_MAINNET,
    signature: SIGNATURE,
    signer: '11111111111111111111111111111112',
    to: '11111111111111111111111111111113',
    mint: USDC_MINT_MAINNET,
    amount: '1500000',
    fee: relay === null ? '0' : '20000',
    relay,
    fee_payer: relay === null ? '11111111111111111111111111111112' : RELAY_FEE_PAYER,
    payment_id: relay === null ? null : 'pay_1',
    message_sha256: 'a'.repeat(64),
    effects: {
      token_out: [{ mint: USDC_MINT_MAINNET, amount: '1500000' }],
      lamports_out: '0',
      fee_payer: relay === null ? '11111111111111111111111111111112' : RELAY_FEE_PAYER,
    },
    why: null,
    tier: 'encrypted-file',
    hijack_bound: 'balance',
  };
}

interface SendRow {
  name: string;
  status: string;
  relay: string | null;
  outcome: string;
  /** Whether the answer's signature is recorded as `txid`. */
  txid: boolean;
}

const RELAY = 'https://relay.example';

const ROWS: SendRow[] = [
  {
    name: 'a relayed send the relay calls settled: its receipt names the txid',
    status: 'settled',
    relay: RELAY,
    outcome: 'submitted',
    txid: true,
  },
  {
    name: 'a relayed send the relay has not seen land yet',
    status: 'pending',
    relay: RELAY,
    outcome: 'submitted',
    txid: false,
  },
  {
    name: 'a send the wallet sent itself and read confirmed',
    status: 'confirmed',
    relay: null,
    outcome: 'confirmed',
    txid: true,
  },
  {
    name: 'a send the wallet sent itself and read finalized',
    status: 'finalized',
    relay: null,
    outcome: 'confirmed',
    txid: true,
  },
  {
    name: 'a send the wallet sent itself, its landing not seen yet',
    status: 'pending',
    relay: null,
    outcome: 'submitted',
    txid: true,
  },
];

describe("a send is counted by the wallet's own knowledge", () => {
  it.each(ROWS)('$name', ({ status, relay, outcome, txid }) => {
    const line = sendLine(status, relay);
    expect(outcomeOf('send', line)).toBe(outcome);
    const { fields } = opFieldsOf('send', { to: line.to, amount: '1.5', chain: 'solana' }, line);
    expect(fields.outcome).toBe(outcome);
    expect(fields.rail).toBe(relay === null ? 'send' : 'relay');
    if (txid) expect(fields.txid).toBe(SIGNATURE);
    else expect(fields).not.toHaveProperty('txid');
  });

  it('never counts a relay-settled send as confirmed, whatever else its line says', () => {
    for (const extra of [{}, { why: 'landed' }, { status: 'settled', confirmation: 'finalized' }]) {
      const line = { ...sendLine('settled', RELAY), ...extra };
      expect(outcomeOf('send', line)).toBe('submitted');
    }
  });
});
