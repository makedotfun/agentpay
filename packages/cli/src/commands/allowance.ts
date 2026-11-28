import { allowanceRequest, allowanceShow } from '@agentpay/wallet/allowance';
import { approveReaderOf } from '@agentpay/wallet/service';
import { type Command, type CommandCall, requiredFlag, stringFlag } from '../frame.ts';
import type { OwnerCall } from './wallet-admin.ts';

/**
 * The delegate allowance (`@agentpay/wallet/allowance`), each one JSON line:
 *
 * - `allowance request --owner A --amount N [--chain C] [--wallet W]`: the owner's
 *   `ApproveChecked` of this wallet for N USDC on A's USDC token account, as an UNSIGNED base64
 *   transaction (`transaction`) for the owner to sign and send in the owner's own wallet, with the
 *   address to approve (`delegate`) and the policy entry the owner records once it lands
 *   (`allowance`, under the policy's `allowance` field). The owner is its fee payer and only
 *   signer; nothing here signs it, and no verb or tool signs an approve.
 * - `allowance show`: the policy's allowance as the chain has it now: what it lets the wallet in
 *   use move (`spendable`, the smaller of the delegated amount and the account's balance), or why
 *   it cannot. It reads `status`, so over a signer's socket it is the signer's policy and chain.
 *
 * Recording the allowance is `policy set allowance <json>` on the vault's own user: it widens what
 * the wallet signs, so it needs that user's interactive terminal. `pay` draws on
 * the allowance only when the wallet's own USDC does not cover a price, and the gate refuses a draw
 * beside a pinned program's instruction (its simulated path counts only accounts the wallet owns)
 * and a draw whose fee payer is the allowance's owner. No refusal repeats an argument's value.
 */

export const allowanceRequestCommand: Command = {
  name: 'allowance request',
  spec: {
    flags: {
      owner: {
        type: 'string',
        required: true,
        meaning:
          "the owner of the USDC to draw on (base58): the approve's fee payer and only signer, " +
          'never a fee payer of a payment',
      },
      amount: {
        type: 'string',
        required: true,
        meaning: 'the USDC the owner lets this wallet move (2, 0.5)',
      },
      chain: {
        type: 'string',
        default: 'solana',
        meaning: 'a Solana CAIP-2 id, or solana (mainnet)',
      },
      wallet: {
        type: 'string',
        meaning: 'the Solana wallet to approve (its name or address); default the one in use',
      },
    },
    exclusive: [],
    stdin: 'none',
    positionals: 'none',
  },
  run: (call) => {
    const wallet = stringFlag(call, 'wallet');
    return allowanceRequest(
      { service: call.service, reader: approveReaderOf(optionsOf(call)) },
      {
        owner: requiredFlag(call, 'owner'),
        amount: requiredFlag(call, 'amount'),
        chain: requiredFlag(call, 'chain'),
        ...(wallet === undefined ? {} : { wallet }),
      },
    );
  },
};

export const allowanceShowCommand: Command = {
  name: 'allowance show',
  spec: { flags: {}, exclusive: [], stdin: 'none', positionals: 'none' },
  run: (call) => allowanceShow(call.service),
};

/** The service's options as `run()` opened it; a call made without them reads its own env. */
function optionsOf(call: CommandCall): OwnerCall['owner']['options'] {
  const given = (call as Partial<OwnerCall>).owner;
  return given?.options ?? { env: call.env, envOwner: 'caller', cwd: call.cwd };
}
