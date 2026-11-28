import {
  AccountRole,
  type Address,
  fixEncoderSize,
  getAddressEncoder,
  getBytesEncoder,
  getI64Encoder,
  getStructEncoder,
  getU16Encoder,
  getU64Encoder,
  type Instruction,
} from '@solana/kit';
import {
  getSetComputeUnitLimitInstruction,
  getSetComputeUnitPriceInstruction,
} from '@solana-program/compute-budget';
import { SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import {
  compileFixture,
  DISCRIMINATORS,
  type MakefunTransaction,
  type MakefunWorld,
  meta,
  RENT,
  SIDE_MARKET_PROGRAM,
  worldAccounts,
} from './rails.ts';

/**
 * Make.fun's side-market bets: one `trade` instruction for every buy and sell (`delta` signed: +
 * buys YES, - sells YES, - buys NO, + sells NO), a first buy carrying `open_ticket` before it.
 * Legacy, no lookup table; the operator is the fee payer (and pays a new ticket's rent), the
 * wallet the other signer.
 * Instructions: `SetComputeUnitLimit` (400 000), an optional `SetComputeUnitPrice`, the optional
 * `open_ticket`, the `trade`.
 */

/** `trade`'s accounts in the generated client's order, with their roles. */
export const TRADE_ACCOUNTS: readonly (readonly [name: string, role: AccountRole])[] = [
  ['wallet', AccountRole.READONLY_SIGNER],
  ['payer', AccountRole.WRITABLE_SIGNER],
  ['config', AccountRole.READONLY],
  ['market', AccountRole.WRITABLE],
  ['mint', AccountRole.READONLY],
  ['vault', AccountRole.WRITABLE],
  ['fees', AccountRole.WRITABLE],
  ['ticket', AccountRole.WRITABLE],
  ['walletToken', AccountRole.WRITABLE],
  ['tokenProgram', AccountRole.READONLY],
  ['systemProgram', AccountRole.READONLY],
  ['eventAuthority', AccountRole.READONLY],
  ['program', AccountRole.READONLY],
];

/** `open_ticket`'s accounts in the generated client's order, with their roles. */
export const OPEN_TICKET_ACCOUNTS: readonly (readonly [name: string, role: AccountRole])[] = [
  ['operator', AccountRole.WRITABLE_SIGNER],
  ['config', AccountRole.READONLY],
  ['market', AccountRole.WRITABLE],
  ['ticket', AccountRole.WRITABLE],
  ['systemProgram', AccountRole.READONLY],
  ['eventAuthority', AccountRole.READONLY],
  ['program', AccountRole.READONLY],
];

/** `trade`'s data: discriminator, `outcomeId` u16, `delta` i64, `limit` u64 (26 bytes). */
export function tradeData(outcomeId: number, delta: bigint, limit: bigint): Uint8Array {
  return Uint8Array.from(
    getStructEncoder([
      ['discriminator', fixEncoderSize(getBytesEncoder(), 8)],
      ['outcomeId', getU16Encoder()],
      ['delta', getI64Encoder()],
      ['limit', getU64Encoder()],
    ]).encode({ discriminator: DISCRIMINATORS.trade, outcomeId, delta, limit }),
  );
}

/** `open_ticket`'s data: discriminator, the trader's wallet (32 bytes). */
export function openTicketData(wallet: Address): Uint8Array {
  return Uint8Array.from([...DISCRIMINATORS.open_ticket, ...getAddressEncoder().encode(wallet)]);
}

export interface TradeOptions {
  /** Default `buy`. */
  side?: 'buy' | 'sell';
  /** Default `yes`. */
  outcome?: 'yes' | 'no';
  /** The market's outcome id. Default 0. */
  outcomeId?: number;
  /** Shares bought or sold. Default 10. */
  shares?: bigint;
  /** What the shares cost (buy) or pay (sell), in base units, before the fee. Default 2 USDC. */
  value?: bigint;
  /** The market's fee on the trade. Default 2 % of `value`. */
  fee?: bigint;
  /** Carry `open_ticket` first (a first buy). Default false. */
  openTicket?: boolean;
  /** A `SetComputeUnitPrice`, in micro-lamports per unit, or none. Default none. */
  priorityMicroLamports?: bigint;
}

/** A trade fixture with what it moves. */
export interface TradeFixture extends MakefunTransaction {
  side: 'buy' | 'sell';
  outcomeId: number;
  /** `trade`'s signed share count. */
  delta: bigint;
  /** A buy's most it spends, a sell's least it takes (base units, fee included). */
  limit: bigint;
  value: bigint;
  fee: bigint;
  openTicket: boolean;
  /** USDC out of the wallet: a buy's value and fee, a sell's 0. */
  usdcOut: bigint;
}

/** One `trade` (with `open_ticket` when asked), the operator paying. */
export function trade(world: MakefunWorld, o: TradeOptions = {}): TradeFixture {
  const k = world.keys;
  const wallet = k.wallet.address;
  const operator = k.operator.address;
  const side = o.side ?? 'buy';
  const outcome = o.outcome ?? 'yes';
  const outcomeId = o.outcomeId ?? 0;
  const shares = o.shares ?? 10n;
  const value = o.value ?? 2_000_000n;
  const fee = o.fee ?? value / 50n;
  const openTicket = o.openTicket ?? false;
  const positive = (side === 'buy') === (outcome === 'yes');
  const delta = positive ? shares : -shares;
  const limit = side === 'buy' ? value + fee + value / 20n : value - value / 20n;
  const named: Record<string, Address> = {
    wallet,
    payer: operator,
    operator,
    config: world.marketConfig,
    market: world.market,
    mint: world.mint,
    vault: world.marketVault,
    fees: world.marketFees,
    ticket: world.ticket,
    walletToken: world.tokenAccounts.wallet,
    tokenProgram: TOKEN_PROGRAM_ADDRESS,
    systemProgram: SYSTEM_PROGRAM_ADDRESS,
    eventAuthority: world.marketEventAuthority,
    program: SIDE_MARKET_PROGRAM,
  };
  const instructions: Instruction[] = [getSetComputeUnitLimitInstruction({ units: 400_000 })];
  if (o.priorityMicroLamports !== undefined) {
    instructions.push(
      getSetComputeUnitPriceInstruction({ microLamports: o.priorityMicroLamports }),
    );
  }
  if (openTicket) {
    instructions.push({
      programAddress: SIDE_MARKET_PROGRAM,
      accounts: OPEN_TICKET_ACCOUNTS.map(([name, role]) => meta(named[name] as Address, role)),
      data: openTicketData(wallet),
    });
  }
  instructions.push({
    programAddress: SIDE_MARKET_PROGRAM,
    accounts: TRADE_ACCOUNTS.map(([name, role]) => meta(named[name] as Address, role)),
    data: tradeData(outcomeId, delta, limit),
  });
  const fixture = compileFixture({
    name: `trade, ${side} ${outcome}${openTicket ? ', opening the ticket' : ''}`,
    version: 'legacy',
    feePayer: operator,
    instructions,
    before: worldAccounts(world, { ticket: !openTicket }),
    unitsConsumed: openTicket ? 71_000n : 48_000n,
    effect: (ledger) => {
      if (openTicket) {
        ledger.create(
          world.ticket,
          { programOwner: SIDE_MARKET_PROGRAM, lamports: RENT.ticket },
          operator,
        );
      }
      if (side === 'buy') {
        ledger.tokens(world.tokenAccounts.wallet, world.marketVault, value);
        ledger.tokens(world.tokenAccounts.wallet, world.marketFees, fee);
      } else {
        ledger.tokens(world.marketVault, world.tokenAccounts.wallet, value);
        ledger.tokens(world.marketVault, world.marketFees, fee);
      }
    },
  });
  return {
    ...fixture,
    side,
    outcomeId,
    delta,
    limit,
    value,
    fee,
    openTicket,
    usdcOut: side === 'buy' ? value + fee : 0n,
  };
}
