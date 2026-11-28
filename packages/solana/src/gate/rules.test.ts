import { AccountRole, type Address, createNoopSigner, type Instruction } from '@solana/kit';
import { getSetComputeUnitPriceInstruction } from '@solana-program/compute-budget';
import { getTransferSolInstruction, SYSTEM_PROGRAM_ADDRESS } from '@solana-program/system';
import { TOKEN_PROGRAM_ADDRESS } from '@solana-program/token';
import { beforeAll, describe, expect, it } from 'vitest';
import { RULES, SOLANA_DEVNET, USDC_MINT_MAINNET } from '../contract.ts';
import {
  classifyInstructions,
  type DecodedTransaction,
  decodeWire,
  resolveLookups,
} from '../decode.ts';
import {
  compileWire,
  ENTRY_FEE_FUND,
  ENTRY_FEE_POT,
  type FixtureKeys,
  fakeReader,
  fixtureChain,
  fixtureKeys,
  fixturePolicy,
  freshAddress,
  type GateCase,
  legsTo,
  memoInstruction,
  moreCases,
  PROXY_RAILS_ID,
  proxyCases,
  proxyRails,
  tokenAccountOf,
  transferCheckedInstruction,
  X402_FIXTURE_ORIGIN,
  x402Payment,
} from '../fixtures.ts';
import {
  claimClearance,
  claimLookupTable,
  claimLookupTableTeardown,
  claimTopUp,
  entryFeeHousePaid,
  entryFeeQuote,
  feeOf,
  lookupTableRentAt,
  LAMPORTS_PER_SIGNATURE as MAKEFUN_LAMPORTS_PER_SIGNATURE,
  MAKEFUN_ORIGIN,
  type MakefunWorld,
  makefunPolicy,
  makefunReader,
  makefunWorld,
  type TestRails,
  testRails,
  trade,
} from '../fixtures-makefun.ts';
import { pinnedProgramsOf } from '../instructions.ts';
import { tokenOutOf } from './payments.ts';
import {
  allowedMints,
  checkLifetime,
  checkMintCaps,
  checkMints,
  checkSigners,
  checkWalletRoles,
  checkWalletSigns,
  checkX402Pin,
  decimalUnits,
  type GateFailure,
  isFailure,
  judgeFeePayer,
  LAMPORTS_PER_SIGNATURE,
  LOOKUP_TABLE_RAIL,
  lookupTableRent,
  networkFee,
  otherMintsOut,
  type RailVerdict,
  railsJudging,
  solBeyondFees,
  usdcOutOf,
  walletLookupTableOps,
} from './rules.ts';
import type { ChainReader, GatePolicy, PinnedRails, QuoteContext } from './types.ts';

async function classified(
  wire: string,
  rails: readonly PinnedRails[],
  reader?: ChainReader,
): Promise<DecodedTransaction> {
  const decoded = await resolveLookups(decodeWire(wire, 'base64'), reader);
  return classifyInstructions(decoded, pinnedProgramsOf(rails));
}

async function caseTx(c: GateCase): Promise<DecodedTransaction> {
  return classified(c.wire, c.context.rails, c.context.reader);
}

function byName(cases: readonly GateCase[], part: string): GateCase {
  const found = cases.find((c) => c.name.includes(part));
  if (!found) throw new Error(`no case named like ${part}`);
  return found;
}

function failure(value: RailVerdict | GateFailure | null): GateFailure {
  if (!isFailure(value)) throw new Error(`expected a failure, got ${JSON.stringify(value?.kind)}`);
  return value;
}

function rail(value: RailVerdict | GateFailure): RailVerdict {
  if (isFailure(value)) throw new Error(`expected a rail, got ${value.rule}: ${value.why}`);
  return value;
}

let keys: FixtureKeys;
let proxy: GateCase[];
let more: GateCase[];
let world: MakefunWorld;
let rails: TestRails;

beforeAll(async () => {
  keys = await fixtureKeys();
  proxy = await proxyCases({ keys });
  more = await moreCases({ keys });
  world = await makefunWorld();
  rails = await testRails(world.keys);
});

describe('checkWalletSigns', () => {
  it('passes a transaction the wallet must sign', async () => {
    const tx = await caseTx(byName(proxy, 'x402 exact'));
    expect(checkWalletSigns(tx, keys.wallet)).toBeNull();
  });

  it('refuses one the wallet is no signer of', async () => {
    const tx = await caseTx(byName(proxy, 'x402 exact'));
    expect(checkWalletSigns(tx, freshAddress())?.rule).toBe('not_a_signer');
  });
});

describe('checkLifetime', () => {
  it('passes a blockhash lifetime', async () => {
    expect(checkLifetime(await caseTx(byName(proxy, 'x402 exact')))).toBeNull();
  });

  it('refuses a durable nonce', async () => {
    const result = checkLifetime(await caseTx(byName(more, 'durable nonce')));
    expect(result).toMatchObject({ kind: 'refuse', rule: 'durable_nonce' });
  });

  /** A System `AdvanceNonceAccount` (tag 4) naming `accounts` only, first or after a payment. */
  async function advanceNaming(accounts: readonly Address[], first: boolean, data = [4, 0, 0, 0]) {
    const advance: Instruction = {
      programAddress: SYSTEM_PROGRAM_ADDRESS,
      accounts: accounts.map((address) => ({
        address,
        role: address === keys.sponsor ? AccountRole.READONLY_SIGNER : AccountRole.WRITABLE,
      })),
      data: Uint8Array.from(data),
    };
    const legs = await legsTo(keys, [{ owner: keys.payee, amount: 1n }]);
    const rest = [...legs.map(transferCheckedInstruction), memoInstruction('x')];
    const wire = compileWire({
      version: 0,
      feePayer: keys.sponsor,
      instructions: first ? [advance, ...rest] : [...rest, advance],
    }).wire;
    return classified(wire, []);
  }

  it.each([
    ['the nonce account, then its authority, first', true, 'nonce-authority'],
    ['its authority, then the nonce account, first', true, 'authority-nonce'],
    ['the nonce account, then its authority, last', false, 'nonce-authority'],
    ['its authority, then the nonce account, last', false, 'authority-nonce'],
  ] as const)('refuses a nonce advance naming two accounts: %s', async (_name, first, order) => {
    const pair = [keys.nonceAccount, keys.sponsor];
    const tx = await advanceNaming(order === 'nonce-authority' ? pair : pair.reverse(), first);
    expect(tx.instructions.some((ix) => ix.kind === 'system-advance-nonce')).toBe(false);
    expect(checkLifetime(tx)).toMatchObject({ kind: 'refuse', rule: 'durable_nonce' });
  });

  it('refuses one naming a single account, or with trailing data bytes', async () => {
    const one = await advanceNaming([keys.nonceAccount], true);
    expect(checkLifetime(one)?.rule).toBe('durable_nonce');
    const trailing = await advanceNaming([keys.nonceAccount, keys.sponsor], false, [4, 0, 0, 0, 7]);
    expect(checkLifetime(trailing)?.rule).toBe('durable_nonce');
  });

  it('passes a System instruction of another tag', async () => {
    // Tag 2 is TransferSol; with no lamports it is no transfer the reader parses, and no nonce.
    expect(
      checkLifetime(await advanceNaming([keys.nonceAccount, keys.sponsor], true, [2, 0, 0, 0])),
    ).toBeNull();
  });
});

describe('networkFee', () => {
  it('is 5 000 a signature plus price times limit, rounded up', async () => {
    const payment = await x402Payment(keys, { version: 0 });
    const fee = networkFee(await classified(payment.wire, []));
    // Two signers (sponsor, wallet); 20 000 units at 1 micro-lamport is 0.02, rounded up to 1.
    expect(fee).toEqual({ signatures: 2n * LAMPORTS_PER_SIGNATURE, priority: 1n, total: 10_001n });
  });

  it("reads a v1 message's priority fee from its config", async () => {
    const payment = await x402Payment(keys, { version: 1 });
    expect(networkFee(await classified(payment.wire, [])).total).toBe(10_001n);
  });

  it("agrees with the Make.fun fixtures' fee, with and without a priority price", async () => {
    expect(MAKEFUN_LAMPORTS_PER_SIGNATURE).toBe(LAMPORTS_PER_SIGNATURE);
    for (const fx of [
      await claimClearance(world),
      trade(world, { priorityMicroLamports: 12_345n }),
      entryFeeQuote(world),
    ]) {
      const tx = await classified(fx.wire, [rails.pinned]);
      expect(networkFee(tx).total).toBe(feeOf(fx.instructions, fx.signers.length));
    }
  });

  it('budgets 200 000 units an instruction when no limit is set', async () => {
    const legs = await legsTo(keys, [{ owner: keys.payee, amount: 1n }]);
    const wire = compileWire({
      version: 'legacy',
      feePayer: keys.wallet,
      instructions: [
        getSetComputeUnitPriceInstruction({ microLamports: 10n }),
        ...legs.map(transferCheckedInstruction),
        memoInstruction('m'),
      ],
    }).wire;
    // 2 instructions × 200 000 units × 10 micro-lamports = 4 lamports.
    expect(networkFee(await classified(wire, [])).priority).toBe(4n);
  });
});

describe('judgeFeePayer', () => {
  async function judge(
    c: GateCase,
    o: {
      policy?: Partial<GatePolicy>;
      quote?: QuoteContext | null;
      rails?: readonly PinnedRails[];
    } = {},
  ) {
    const quote = o.quote === null ? undefined : (o.quote ?? c.context.quote);
    return judgeFeePayer({
      decoded: await caseTx(c),
      wallet: keys.wallet,
      chain: keys.chain,
      rails: o.rails ?? c.context.rails,
      policy: { ...c.context.policy, ...o.policy },
      ...(quote === undefined ? {} : { quote }),
    });
  }

  it('names the pinned x402 origin whose fee payer pays', async () => {
    const verdict = rail(await judge(byName(proxy, 'x402 exact')));
    expect(verdict).toMatchObject({
      rail: X402_FIXTURE_ORIGIN,
      railKind: 'x402',
      walletPaysFee: false,
      selfFeeLamports: 0n,
      feePayer: keys.sponsor,
      cosigners: [],
    });
  });

  it('names a pinned origin by its fee payer when no quote is bound', async () => {
    const verdict = rail(await judge(byName(proxy, 'x402 exact'), { quote: null }));
    expect(verdict.rail).toBe(X402_FIXTURE_ORIGIN);
  });

  it("refuses a pinned origin's quote paid by another key", async () => {
    const c = byName(proxy, 'x402 exact');
    const pin = { ...c.context.policy.x402.origins[0], fee_payer: keys.stranger } as never;
    const result = await judge(c, {
      policy: { x402: { origins: [pin], unlisted_per_day_usdc: 10_000_000n } },
    });
    expect(failure(result).rule).toBe('fee_payer_not_pinned');
  });

  it('holds an x402 quote from an unlisted origin, and allows it inside unlisted_per_day_usdc', async () => {
    const c = byName(proxy, 'x402 exact');
    const held = failure(
      await judge(c, { policy: { x402: { origins: [], unlisted_per_day_usdc: 0n } } }),
    );
    expect(held).toMatchObject({
      kind: 'hold',
      rule: 'x402_origin_unlisted',
      intent: { counterparty: X402_FIXTURE_ORIGIN, ceiling: 1_500_000n },
    });
    expect(held.why).toContain('unlisted_per_day_usdc');
    // What is held and the owner's step first, the explanation after.
    expect(
      held.why.startsWith(
        `the x402 origin ${X402_FIXTURE_ORIGIN} is held for the wallet's owner, whose step is to ` +
          "pin it under the policy's x402.origins, or raise x402.unlisted_per_day_usdc to cover " +
          "1500000 (the policy file is the wallet owner's to change): ",
      ),
    ).toBe(true);
    expect(held.why).not.toMatch(/agentpay |`|\{/);
    const roomy = rail(
      await judge(c, { policy: { x402: { origins: [], unlisted_per_day_usdc: 1_500_000n } } }),
    );
    expect(roomy).toMatchObject({ rail: X402_FIXTURE_ORIGIN, railKind: 'x402-unlisted' });
    const short = await judge(c, {
      policy: { x402: { origins: [], unlisted_per_day_usdc: 1_499_999n } },
    });
    expect(failure(short).rule).toBe('x402_origin_unlisted');
  });

  it('refuses a fee payer nothing pins, saying how to pin the rails', async () => {
    const c = byName(proxy, 'x402 exact');
    const result = await judge(c, {
      quote: null,
      policy: { x402: { origins: [], unlisted_per_day_usdc: 0n } },
    });
    expect(failure(result)).toMatchObject({ kind: 'refuse', rule: 'fee_payer_not_pinned' });
    const bare = failure(result).why;
    // What is refused, then whose step it is, then why; no command.
    expect(bare).toContain(
      "no --origin names the site, so pass --origin <the site's origin>: a site agentpay does not " +
        "ship needs the wallet's owner to list it under rails.publishers (or pin this fee payer " +
        "under x402.origins or relays) in the policy file, which is the wallet owner's to change; " +
        'a publisher agentpay ships or the owner lists is pinned by itself on the first signature ' +
        'that names --origin',
    );
    expect(bare).not.toMatch(/agentpay rails|`|\{/);
    const named = await judgeFeePayer({
      decoded: await caseTx(c),
      wallet: keys.wallet,
      chain: keys.chain,
      rails: [],
      policy: { ...c.context.policy, x402: { origins: [], unlisted_per_day_usdc: 0n } },
      origin: 'https://make.fun',
    });
    expect(failure(named).why).toContain('nothing is pinned for https://make.fun on this chain: ');
    expect(failure(named).why).toContain('rails.publishers');
    expect(failure(named).why).not.toMatch(/agentpay rails|`|\{/);
  });

  it('names a pinned relay by its fee payer', async () => {
    const c = byName(proxy, 'x402 exact');
    const relay = {
      origin: 'https://relay.agentpay.test',
      fee_payer: keys.sponsor,
      fee_to: keys.payee,
    };
    const policy = { x402: { origins: [], unlisted_per_day_usdc: 0n }, relays: [relay] };
    expect(rail(await judge(c, { quote: null, policy }))).toMatchObject({
      rail: relay.origin,
      railKind: 'relay',
    });
    const send: QuoteContext = {
      kind: 'send',
      to: keys.payee,
      mint: keys.mint,
      amount: 1n,
      relay: 'https://other.test',
    };
    expect(failure(await judge(c, { quote: send, policy })).rule).toBe('fee_payer_not_pinned');
  });

  it("names a pinned rails file by its fee_payers, with the file's cosigners", async () => {
    const fx = entryFeeHousePaid(world);
    const verdict = rail(
      await judgeFeePayer({
        decoded: await classified(fx.wire, [rails.pinned]),
        wallet: world.keys.wallet.address,
        chain: rails.payload.cluster,
        rails: [rails.pinned],
        policy: makefunPolicy(),
      }),
    );
    expect(verdict).toMatchObject({
      rail: 'make.fun',
      railKind: 'rails',
      rails: rails.pinned,
      cosigners: [
        world.keys.compliance.address,
        world.keys.curator.address,
        world.keys.operator.address,
      ],
      walletPaysFee: false,
    });
  });

  it('a wallet-paid transaction takes its rail from the memo prefix and house accounts it names', async () => {
    const c = byName(proxy, 'as quoted');
    const verdict = rail(await judge(c));
    expect(verdict).toMatchObject({
      rail: PROXY_RAILS_ID,
      railKind: 'rails',
      walletPaysFee: true,
      selfFeeLamports: 5_000n,
    });
    // The same legs with no memo still name the rails file by its house accounts' token accounts.
    const legs = await legsTo(keys, [
      { owner: keys.escrow, amount: ENTRY_FEE_POT },
      { owner: keys.fund, amount: ENTRY_FEE_FUND },
    ]);
    const bare = compileWire({
      version: 'legacy',
      feePayer: keys.wallet,
      instructions: legs.map(transferCheckedInstruction),
    });
    const byHouse = await judgeFeePayer({
      decoded: await classified(bare.wire, c.context.rails),
      wallet: keys.wallet,
      chain: keys.chain,
      rails: c.context.rails,
      policy: c.context.policy,
    });
    expect(rail(byHouse).rail).toBe(PROXY_RAILS_ID);
  });

  it('a wallet-paid claim takes its rail from the pinned program', async () => {
    const fx = await claimClearance(world);
    const verdict = rail(
      await judgeFeePayer({
        decoded: await classified(fx.wire, [rails.pinned]),
        wallet: world.keys.wallet.address,
        chain: rails.payload.cluster,
        rails: [rails.pinned],
        policy: makefunPolicy(),
      }),
    );
    expect(verdict).toMatchObject({
      rail: 'make.fun',
      walletPaysFee: true,
      selfFeeLamports: 10_000n,
    });
  });

  it('refuses the wallet as fee payer above self_fee_lamports_per_day', async () => {
    const c = byName(proxy, 'as quoted');
    expect(failure(await judge(c, { policy: { self_fee_lamports_per_day: 4_999n } })).rule).toBe(
      'wallet_is_fee_payer',
    );
    expect(rail(await judge(c, { policy: { self_fee_lamports_per_day: 5_000n } })).rail).toBe(
      PROXY_RAILS_ID,
    );
  });

  it('refuses a wallet-paid transaction no rails file names, and takes a send intent', async () => {
    const c = byName(proxy, 'as quoted');
    expect(failure(await judge(c, { rails: [] })).rule).toBe('wallet_is_fee_payer');
    const unnamed = failure(await judge(c, { rails: [] })).why;
    expect(unnamed).toContain(
      'this wallet pays the fee of a transaction no pinned rails file and no send intent names: ' +
        "no --origin names the site, so pass --origin <the site's origin>: a site agentpay does " +
        "not ship needs the wallet's owner to list it under rails.publishers in the policy file",
    );
    expect(unnamed).not.toMatch(/agentpay rails|`|\{/);
    const send: QuoteContext = { kind: 'send', to: keys.escrow, mint: keys.mint, amount: 1n };
    expect(rail(await judge(c, { rails: [], quote: send }))).toMatchObject({
      rail: 'send',
      railKind: 'send',
      walletPaysFee: true,
    });
  });

  it('ignores a rails file pinned for another cluster', async () => {
    const c = byName(proxy, 'as quoted');
    const devnet = proxyRails(keys);
    const other: PinnedRails = {
      ...devnet,
      payload: { ...devnet.payload, cluster: SOLANA_DEVNET },
    };
    expect(failure(await judge(c, { rails: [other] })).rule).toBe('wallet_is_fee_payer');
  });
});

describe('checkSigners', () => {
  async function verdictFor(c: GateCase): Promise<RailVerdict> {
    return rail(
      await judgeFeePayer({
        decoded: await caseTx(c),
        wallet: keys.wallet,
        chain: keys.chain,
        rails: c.context.rails,
        policy: c.context.policy,
        ...(c.context.quote ? { quote: c.context.quote } : {}),
      }),
    );
  }

  it('passes the wallet and the fee payer', async () => {
    const c = byName(proxy, 'x402 exact');
    expect(checkSigners(await caseTx(c), keys.wallet, await verdictFor(c))).toBeNull();
  });

  it('refuses a third required signer', async () => {
    const c = byName(proxy, 'third required signer');
    const result = checkSigners(await caseTx(c), keys.wallet, await verdictFor(c));
    expect(result).toMatchObject({ kind: 'refuse', rule: 'unknown_signer' });
    expect(result?.why).toContain(keys.stranger);
  });

  it("passes a rails file's cosigner, and refuses it once the file drops it", async () => {
    const fx = await claimTopUp(world);
    const tx = await classified(fx.wire, [rails.pinned]);
    const input = {
      decoded: tx,
      wallet: world.keys.wallet.address,
      chain: rails.payload.cluster,
      policy: makefunPolicy(),
    };
    const listed = rail(await judgeFeePayer({ ...input, rails: [rails.pinned] }));
    expect(checkSigners(tx, world.keys.wallet.address, listed)).toBeNull();
    const dropped = await testRails(world.keys, (p) => ({ ...p, cosigners: [] }));
    const unlisted = rail(await judgeFeePayer({ ...input, rails: [dropped.pinned] }));
    expect(checkSigners(tx, world.keys.wallet.address, unlisted)?.rule).toBe('unknown_signer');
  });
});

describe('checkWalletRoles', () => {
  async function roles(c: GateCase, policy: Partial<GatePolicy> = {}) {
    const decoded = await caseTx(c);
    const fullPolicy = { ...c.context.policy, ...policy };
    const verdict = rail(
      await judgeFeePayer({
        decoded,
        wallet: keys.wallet,
        chain: keys.chain,
        rails: c.context.rails,
        policy: fullPolicy,
        ...(c.context.quote ? { quote: c.context.quote } : {}),
      }),
    );
    return checkWalletRoles({
      decoded,
      wallet: keys.wallet,
      policy: fullPolicy,
      verdict,
      chain: keys.chain,
      reader: c.context.reader,
    });
  }

  it('passes the wallet as the authority of transfers out of its own token account', async () => {
    expect(await roles(byName(proxy, 'x402 exact'))).toBeNull();
    expect(await roles(byName(proxy, 'as quoted'))).toBeNull();
  });

  it('refuses the wallet as the source of a SOL transfer', async () => {
    expect((await roles(byName(proxy, '1 SOL System transfer')))?.rule).toBe('wallet_role');
  });

  it('refuses the wallet as owner in an Approve, a SetAuthority or a CloseAccount', async () => {
    expect((await roles(byName(proxy, 'Approve to a stranger')))?.rule).toBe('wallet_role');
    expect((await roles(byName(more, 'SetAuthority')))?.rule).toBe('wallet_role');
    expect((await roles(byName(more, 'CloseAccount')))?.rule).toBe('wallet_role');
  });

  it('leaves an unknown instruction to the unexplained rule', async () => {
    expect(await roles(byName(proxy, 'unknown program'))).toBeNull();
  });

  it('refuses the wallet as the authority of a transfer out of an account not its own', async () => {
    const source = await tokenAccountOf(keys.stranger, keys.mint);
    const leg = {
      source,
      mint: keys.mint,
      destination: await tokenAccountOf(keys.payee, keys.mint),
      authority: keys.wallet,
      amount: 1n,
      decimals: keys.decimals,
      owner: keys.payee,
    };
    const wire = compileWire({
      version: 0,
      feePayer: keys.sponsor,
      instructions: [transferCheckedInstruction(leg), memoInstruction('x')],
    }).wire;
    const decoded = await classified(wire, []);
    const policy = fixturePolicy(keys);
    const verdict = rail(
      await judgeFeePayer({ decoded, wallet: keys.wallet, chain: keys.chain, rails: [], policy }),
    );
    const result = await checkWalletRoles({
      decoded,
      wallet: keys.wallet,
      policy,
      verdict,
      chain: keys.chain,
      reader: fakeReader(await fixtureChain(keys)),
    });
    expect(result).toMatchObject({ rule: 'wallet_role' });
    expect(result?.why).toContain(source);
  });

  it('passes the wallet as the destination of a SOL transfer and the signer of a memo', async () => {
    const legs = await legsTo(keys, [{ owner: keys.payee, amount: 1n }]);
    const wire = compileWire({
      version: 0,
      feePayer: keys.sponsor,
      instructions: [
        getTransferSolInstruction({
          source: createNoopSigner(keys.sponsor),
          destination: keys.wallet,
          amount: 5n,
        }),
        ...legs.map(transferCheckedInstruction),
        memoInstruction('signed', [keys.wallet]),
      ],
    }).wire;
    const decoded = await classified(wire, []);
    const policy = fixturePolicy(keys);
    const verdict = rail(
      await judgeFeePayer({ decoded, wallet: keys.wallet, chain: keys.chain, rails: [], policy }),
    );
    const reader = fakeReader(await fixtureChain(keys));
    expect(
      await checkWalletRoles({
        decoded,
        wallet: keys.wallet,
        policy,
        verdict,
        chain: keys.chain,
        reader,
      }),
    ).toBeNull();
  });

  it("passes the payee's token account created with the sponsor's rent", async () => {
    expect(await roles(byName(proxy, 'funded by the sponsor'))).toBeNull();
  });

  it('refuses rent the wallet funds on a transaction another key pays for, whatever the cap: wallet_role, exit 4', async () => {
    const c = byName(proxy, 'funded by the wallet');
    expect((await roles(c))?.rule).toBe('wallet_role');
    const raised = await roles(c, { sol_cap_lamports: 3_000_000n });
    expect(raised?.rule).toBe('wallet_role');
    expect(raised?.why).toMatch(
      /makes this wallet fund a token account's rent on a transaction \w+ pays for$/,
    );
    expect(RULES.wallet_role).toBe(4);
  });

  it('passes rent a self-paying wallet funds inside sol_cap_lamports, and refuses it above', async () => {
    const fx = entryFeeQuote(world, { creator: 500_000n });
    const decoded = await classified(fx.wire, [rails.pinned]);
    const wallet = world.keys.wallet.address;
    const judge = async (sol_cap_lamports: bigint, lamportsPerByte?: bigint) => {
      const policy = makefunPolicy({ sol_cap_lamports });
      const verdict = rail(
        await judgeFeePayer({
          decoded,
          wallet,
          chain: rails.payload.cluster,
          rails: [rails.pinned],
          policy,
        }),
      );
      const chain = rails.payload.cluster;
      return checkWalletRoles({
        decoded,
        wallet,
        policy,
        verdict,
        chain,
        reader: makefunReader(fx, lamportsPerByte === undefined ? {} : { lamportsPerByte }),
      });
    };
    // The rent is the chain's: mainnet's 1 488 440 by default, a local validator's 2 039 280.
    expect(await judge(3_000_000n)).toBeNull();
    expect(await judge(1_488_440n)).toBeNull();
    expect((await judge(1_488_439n))?.rule).toBe('rent_not_allowed');
    expect((await judge(1_488_440n, 6_960n))?.rule).toBe('rent_not_allowed');
    expect(await judge(2_039_280n, 6_960n)).toBeNull();
    expect((await judge(2_039_279n, 6_960n))?.rule).toBe('rent_not_allowed');
    expect((await judge(0n))?.rule).toBe('rent_not_allowed');
    // The same kind of fact as `sol_out`, the same exit and words, its numbers carried.
    expect(RULES.rent_not_allowed).toBe(7);
    const over = await judge(1_488_439n);
    expect(over).toMatchObject({
      kind: 'refuse',
      solOut: {
        lamports: 1_488_440n,
        cap: 1_488_439n,
        rent: 'of rent for the token accounts it funds',
      },
      why:
        'solana.sol_cap_lamports in the policy file sets the SOL one transaction may pay beyond ' +
        "its network fee, and the policy file is the wallet owner's to change: this wallet would " +
        'pay 1488440 lamports of rent for the token accounts it funds beyond its fee, above ' +
        'sol_cap_lamports 1488439',
    });
  });

  it('asks the chain for rent only when the wallet funds an account, and fails closed when it cannot', async () => {
    const wallet = world.keys.wallet.address;
    const policy = makefunPolicy();
    const roles = async (fx: { wire: string }, reader: ChainReader) => {
      const decoded = await classified(fx.wire, [rails.pinned]);
      const chain = rails.payload.cluster;
      const verdict = rail(
        await judgeFeePayer({ decoded, wallet, chain, rails: [rails.pinned], policy }),
      );
      return checkWalletRoles({ decoded, wallet, policy, verdict, chain, reader });
    };
    const plain = entryFeeQuote(world);
    const quiet = makefunReader(plain);
    expect(await roles(plain, quiet)).toBeNull();
    expect(quiet.callsTo('rentExemptLamports')).toHaveLength(0);
    const funded = entryFeeQuote(world, { creator: 500_000n });
    const asked = makefunReader(funded);
    expect(await roles(funded, asked)).toBeNull();
    expect(asked.callsTo('rentExemptLamports').map((c) => c.args)).toEqual([[165]]);
    const dead = makefunReader(funded, {
      fail: { rentExemptLamports: new Error('getMinimumBalanceForRentExemption: no answer') },
    });
    await expect(roles(funded, dead)).rejects.toThrow(/no answer/);
  });

  /** Roles of a sponsored transfer out of `source` under `authority`, the wallet a memo signer. */
  async function foreignTransfer(source: Address, authority: Address, accounts = {}) {
    const leg = {
      source,
      mint: keys.mint,
      destination: await tokenAccountOf(keys.payee, keys.mint),
      authority,
      amount: 1_000n,
      decimals: keys.decimals,
      owner: keys.payee,
    };
    const wire = compileWire({
      version: 0,
      feePayer: keys.sponsor,
      instructions: [transferCheckedInstruction(leg), memoInstruction('x', [keys.wallet])],
    }).wire;
    const decoded = await classified(wire, []);
    const policy = fixturePolicy(keys);
    const verdict = rail(
      await judgeFeePayer({ decoded, wallet: keys.wallet, chain: keys.chain, rails: [], policy }),
    );
    const chain = await fixtureChain(keys);
    const reader = fakeReader({ ...chain, accounts: { ...chain.accounts, ...accounts } });
    const result = await checkWalletRoles({
      decoded,
      wallet: keys.wallet,
      policy,
      verdict,
      chain: keys.chain,
      reader,
    });
    return { result, reader };
  }

  it("refuses a transfer out of the wallet's associated token account under another authority", async () => {
    const own = await tokenAccountOf(keys.wallet, keys.mint);
    const { result, reader } = await foreignTransfer(own, keys.stranger);
    expect(result).toMatchObject({ kind: 'refuse', rule: 'wallet_role' });
    expect(result?.why).toContain(own);
    expect(result?.why).toContain(`under the authority ${keys.stranger}`);
    // Derived locally: the reader is not asked.
    expect(reader.callsTo('accountOwners')).toHaveLength(0);
  });

  it('refuses one out of another token account the reader says the wallet owns', async () => {
    const other = freshAddress();
    const owned = {
      [other]: {
        programOwner: TOKEN_PROGRAM_ADDRESS,
        lamports: 2_039_280n,
        token: {
          owner: keys.wallet,
          mint: keys.mint,
          delegate: keys.stranger,
          delegatedAmount: 1_000n,
          closeAuthority: null,
          amount: 5_000n,
        },
      },
    };
    const { result, reader } = await foreignTransfer(other, keys.stranger, owned);
    expect(result).toMatchObject({ rule: 'wallet_role' });
    expect(result?.why).toContain(other);
    expect(reader.callsTo('accountOwners')).toHaveLength(1);
  });

  it("passes another key's transfer out of its own token account beside the wallet", async () => {
    const theirs = await tokenAccountOf(keys.stranger, keys.mint);
    const { result, reader } = await foreignTransfer(theirs, keys.stranger);
    expect(result).toBeNull();
    expect(reader.callsTo('accountOwners')).toHaveLength(1);
  });

  it("leaves a pinned program's instruction to the simulated path", async () => {
    const fx = await claimTopUp(world);
    const decoded = await classified(fx.wire, [rails.pinned]);
    const wallet = world.keys.wallet.address;
    const policy = makefunPolicy();
    const verdict = rail(
      await judgeFeePayer({
        decoded,
        wallet,
        chain: rails.payload.cluster,
        rails: [rails.pinned],
        policy,
      }),
    );
    const chain = rails.payload.cluster;
    expect(
      await checkWalletRoles({
        decoded,
        wallet,
        policy,
        verdict,
        chain,
        reader: makefunReader(fx),
      }),
    ).toBeNull();
  });
});

describe('checkX402Pin', () => {
  async function pinCheck(
    c: GateCase,
    o: { quote?: QuoteContext | null; policy?: Partial<GatePolicy> } = {},
  ) {
    const decoded = await caseTx(c);
    const policy = { ...c.context.policy, ...o.policy };
    const quote = o.quote === null ? undefined : (o.quote ?? c.context.quote);
    const input = {
      decoded,
      wallet: keys.wallet,
      chain: keys.chain,
      rails: c.context.rails,
      policy,
      ...(quote === undefined ? {} : { quote }),
    };
    const verdict = rail(await judgeFeePayer(input));
    const legs = decoded.instructions
      .filter((ix) => ix.kind === 'token-transfer-checked' && ix.authority === keys.wallet)
      .map((ix) => tokenOutOf(ix as Parameters<typeof tokenOutOf>[0]));
    return checkX402Pin({ verdict, legs, chain: keys.chain, policy, ...(quote ? { quote } : {}) });
  }

  it("passes a payment to the pin's pay_to, with or without its quote", async () => {
    const c = byName(proxy, 'x402 exact');
    expect(await pinCheck(c)).toBeNull();
    expect(await pinCheck(c, { quote: null })).toBeNull();
    expect(await pinCheck(byName(proxy, 'funded by the sponsor'))).toBeNull();
  });

  it('refuses a quote naming another payee than the pin', async () => {
    const c = byName(proxy, 'x402 exact');
    if (c.context.quote?.kind !== 'x402') throw new Error('no x402 quote');
    const other: QuoteContext = {
      ...c.context.quote,
      requirement: { ...c.context.quote.requirement, payTo: keys.stranger },
    };
    const result = await pinCheck(c, { quote: other });
    expect(result).toMatchObject({ kind: 'refuse', rule: 'assertion_mismatch' });
    expect(result?.why).toContain(`pays ${keys.stranger}, not the pay_to ${keys.payee}`);
    const feePayer: QuoteContext = {
      ...c.context.quote,
      requirement: {
        ...c.context.quote.requirement,
        extra: { ...c.context.quote.requirement.extra, feePayer: keys.stranger },
      },
    };
    expect((await pinCheck(c, { quote: feePayer }))?.rule).toBe('assertion_mismatch');
  });

  it("refuses a primary leg to another owner than the pin's pay_to, no quote bound", async () => {
    const c = byName(proxy, 'x402 exact');
    const pin = { ...c.context.policy.x402.origins[0], pay_to: keys.stranger } as never;
    const result = await pinCheck(c, {
      quote: null,
      policy: { x402: { origins: [pin], unlisted_per_day_usdc: 0n } },
    });
    expect(result).toMatchObject({ kind: 'refuse', rule: 'assertion_mismatch' });
    expect(result?.why).toContain(`the pay_to ${keys.stranger}`);
  });

  it('passes any rail that is no pinned x402 origin', async () => {
    expect(await pinCheck(byName(proxy, 'as quoted'))).toBeNull();
    const c = byName(proxy, 'x402 exact');
    const unlisted = await pinCheck(c, {
      policy: { x402: { origins: [], unlisted_per_day_usdc: 10_000_000n } },
    });
    expect(unlisted).toBeNull();
  });
});

describe('railsJudging', () => {
  it("takes the chain's rails, and with an origin only those whose origins list it", () => {
    const pinned = proxyRails(keys);
    const acme: PinnedRails = {
      ...pinned,
      payload: { ...pinned.payload, id: 'acme.example', origins: ['https://acme.example'] },
    };
    const devnet: PinnedRails = {
      ...pinned,
      payload: { ...pinned.payload, cluster: SOLANA_DEVNET },
    };
    const all = [pinned, acme, devnet];
    expect(railsJudging(keys.chain, all, undefined)).toEqual([pinned, acme]);
    expect(railsJudging(keys.chain, all, 'https://make.fun/')).toEqual([pinned]);
    expect(railsJudging(keys.chain, all, 'https://acme.example')).toEqual([acme]);
    expect(railsJudging(keys.chain, all, 'https://evil.example')).toEqual([]);
    expect(railsJudging(SOLANA_DEVNET, all, 'https://make.fun')).toEqual([devnet]);
  });
});

describe('checkMints', () => {
  it("allows the chain's USDC, the policy's mints and the rail's", () => {
    const policyMint = freshAddress();
    const railsMint = freshAddress();
    const pinned = proxyRails(keys);
    const withMint: PinnedRails = {
      ...pinned,
      payload: { ...pinned.payload, mints: [railsMint] },
    };
    const allowed = allowedMints(
      keys.chain,
      fixturePolicy(keys, { mints: { [keys.chain]: [policyMint] } }),
      withMint,
    );
    expect([...allowed].sort()).toEqual([USDC_MINT_MAINNET, policyMint, railsMint].sort());
    expect(
      checkMints(
        [
          { mint: USDC_MINT_MAINNET as Address, amount: 1n },
          { mint: policyMint, amount: 2n },
          { mint: railsMint, amount: 3n },
        ],
        allowed,
      ),
    ).toBeNull();
  });

  it('refuses a mint nothing allows', () => {
    const allowed = allowedMints(keys.chain, fixturePolicy(keys), null);
    const other = freshAddress();
    expect(checkMints([{ mint: other, amount: 1n }], allowed)).toMatchObject({
      rule: 'mint_not_allowed',
    });
  });

  it('has no USDC on an unnamed cluster unless the policy lists it', () => {
    const local = 'solana:11111111111111111111111111111111';
    expect(allowedMints(local, fixturePolicy(keys), null).size).toBe(0);
  });

  it("counts the chain's USDC out as USDC units", () => {
    expect(
      usdcOutOf(
        [
          { mint: keys.mint, amount: 4n },
          { mint: keys.mint, amount: 6n },
        ],
        keys.chain,
      ),
    ).toBe(10n);
  });
});

describe('decimalUnits', () => {
  it('reads decimal base units and nothing else', () => {
    expect(decimalUnits('1500000')).toBe(1_500_000n);
    expect(decimalUnits('0')).toBe(0n);
    expect(decimalUnits('01')).toBeNull();
    expect(decimalUnits('1.5')).toBeNull();
    expect(decimalUnits('-1')).toBeNull();
  });
});

describe('a cap counts what it names', () => {
  const other = freshAddress();
  const legs = () => [
    { mint: USDC_MINT_MAINNET as Address, amount: 4n },
    { mint: other, amount: 7n },
    { mint: other, amount: 3n },
  ];

  it("counts only the chain's USDC as USDC, whatever else a rails file or the policy allows", () => {
    expect(usdcOutOf(legs(), keys.chain)).toBe(4n);
    // On a cluster with no known USDC nothing is USDC.
    expect(usdcOutOf(legs(), 'solana:11111111111111111111111111111111')).toBe(0n);
  });

  it('sums every other mint out by mint', () => {
    expect([...otherMintsOut(legs(), keys.chain)]).toEqual([[other, 10n]]);
    const usdcOnly = [{ mint: USDC_MINT_MAINNET as Address, amount: 1n }];
    expect(otherMintsOut(usdcOnly, keys.chain).size).toBe(0);
  });

  it('holds another mint the policy names no cap for, naming the field, and passes a capped one', () => {
    const policy = fixturePolicy(keys, { mints: { [keys.chain]: [other] } });
    // A token payment's legs are its effects too: the ceiling counts them once.
    const held = checkMintCaps(legs(), legs(), keys.chain, policy, PROXY_RAILS_ID);
    expect(held).toMatchObject({
      kind: 'hold',
      rule: 'mint_needs_owner',
      intent: { rail: PROXY_RAILS_ID, counterparty: other, mint: other, ceiling: 10n },
    });
    expect(held?.why).toContain('solana.mint_caps');
    expect(held?.why).toContain("held for the wallet's owner");
    expect(held?.why).not.toMatch(/agentpay |\{/);
    // The owner's step and whose file it is before why.
    const why = held?.why ?? '';
    expect(why).toContain(
      "(the policy file is the wallet owner's to change): it is not the chain's USDC",
    );
    expect(why.indexOf('solana.mint_caps')).toBeLessThan(why.indexOf('counts against no USDC cap'));
    const capped = fixturePolicy(keys, {
      mints: { [keys.chain]: [other] },
      mint_caps: { [keys.chain]: { [other]: { per_tx: 5n, per_day: 50n } } },
    });
    // The cap itself is the window's: the gate only asks that one is named.
    expect(checkMintCaps(legs(), [], keys.chain, capped, PROXY_RAILS_ID)).toBeNull();
    // A cap on another chain is no cap here.
    const elsewhere = fixturePolicy(keys, {
      mint_caps: { [SOLANA_DEVNET]: { [other]: { per_tx: 5n, per_day: 50n } } },
    });
    expect(checkMintCaps([], legs(), keys.chain, elsewhere, PROXY_RAILS_ID)?.rule).toBe(
      'mint_needs_owner',
    );
    const usdc = [{ mint: USDC_MINT_MAINNET as Address, amount: 9n }];
    expect(checkMintCaps(usdc, usdc, keys.chain, policy, 'x')).toBeNull();
  });

  it('counts the lamports paid beyond the network fee, never below 0', () => {
    const effects = (lamports_out: bigint) => ({
      token_out: [],
      lamports_out,
      fee_payer: keys.wallet,
    });
    expect(solBeyondFees({ effects: effects(1_493_441n), selfFeeLamports: 5_001n })).toBe(
      1_488_440n,
    );
    expect(solBeyondFees({ effects: effects(5_000n), selfFeeLamports: 5_000n })).toBe(0n);
    // Sponsored: everything the wallet pays is beyond its (zero) fee.
    expect(solBeyondFees({ effects: effects(2_000n), selfFeeLamports: 0n })).toBe(2_000n);
    expect(solBeyondFees({ effects: effects(0n), selfFeeLamports: 5_000n })).toBe(0n);
  });
});

describe("the wallet's own address lookup tables", () => {
  const ops = async (fx: { wire: string }) =>
    walletLookupTableOps(await classified(fx.wire, [rails.pinned]), world.keys.wallet.address);

  it("reads Make.fun's claim lookup table: create, then extend by the claim's ten addresses", async () => {
    const fx = await claimLookupTable(world);
    expect(await ops(fx)).toEqual([
      { index: 0, action: 'create', table: fx.table, added: 0 },
      { index: 1, action: 'extend', table: fx.table, added: 10 },
    ]);
    // Beside a compute unit limit too.
    expect(await ops(await claimLookupTable(world, { computeUnitLimit: 20_000 }))).toHaveLength(2);
  });

  it('reads a deactivate, and a close whose lamports come back to the wallet', async () => {
    expect(await ops(await claimLookupTableTeardown(world, 'deactivate'))).toMatchObject([
      { action: 'deactivate' },
    ]);
    expect(await ops(await claimLookupTableTeardown(world, 'close'))).toMatchObject([
      { action: 'close' },
    ]);
  });

  it("is none of the wallet's own with another payer, another authority, a freeze, anything beside, or a close to another", async () => {
    const otherKey = world.keys.other.address;
    expect(await ops(await claimLookupTable(world, { payer: otherKey }))).toBeNull();
    expect(await ops(await claimLookupTable(world, { authority: otherKey }))).toBeNull();
    expect(await ops(await claimLookupTable(world, { extra: 'freeze' }))).toBeNull();
    expect(await ops(await claimLookupTable(world, { extra: 'system-transfer' }))).toBeNull();
    expect(
      await ops(await claimLookupTableTeardown(world, 'close', { recipient: otherKey })),
    ).toBeNull();
    // Nor a claim, nor an entry fee.
    expect(await ops(await claimClearance(world))).toBeNull();
    expect(await ops(entryFeeQuote(world))).toBeNull();
  });

  it("is none of the wallet's own when another key pays the fee", async () => {
    const fx = await claimLookupTable(world);
    const decoded = await classified(fx.wire, [rails.pinned]);
    expect(walletLookupTableOps(decoded, world.keys.other.address)).toBeNull();
  });

  it('reads the rent from the chain: the table at its full size, nothing for a teardown', async () => {
    for (const lamportsPerByte of [5_080n, 6_960n]) {
      const fx = await claimLookupTable(world);
      const reader = makefunReader(fx, { lamportsPerByte });
      const read = (await ops(fx)) ?? [];
      expect(await lookupTableRent(read, reader)).toBe(lookupTableRentAt(10, lamportsPerByte));
      expect(reader.callsTo('rentExemptLamports').map((c) => c.args)).toEqual([[56], [376]]);
    }
    for (const action of ['deactivate', 'close'] as const) {
      const fx = await claimLookupTableTeardown(world, action);
      expect(await lookupTableRent((await ops(fx)) ?? [], makefunReader(fx))).toBe(0n);
    }
  });

  it('an extend of a table that exists pays only the rent its new addresses add', async () => {
    const fx = await claimLookupTableTeardown(world, 'deactivate');
    const read = [{ index: 0, action: 'extend' as const, table: fx.table, added: 2 }];
    expect(await lookupTableRent(read, makefunReader(fx))).toBe(
      lookupTableRentAt(12) - lookupTableRentAt(10),
    );
  });

  it('names its rail: the rails of --origin when pinned, else the lookup-table rail', async () => {
    const fx = await claimLookupTable(world);
    const decoded = await classified(fx.wire, [rails.pinned]);
    const input = {
      decoded,
      wallet: world.keys.wallet.address,
      chain: rails.payload.cluster,
      rails: [rails.pinned],
      policy: makefunPolicy(),
    };
    expect(rail(await judgeFeePayer(input))).toMatchObject({
      rail: LOOKUP_TABLE_RAIL,
      railKind: 'lookup-table',
      walletPaysFee: true,
      selfFeeLamports: MAKEFUN_LAMPORTS_PER_SIGNATURE,
    });
    expect(rail(await judgeFeePayer({ ...input, origin: MAKEFUN_ORIGIN }))).toMatchObject({
      rail: rails.payload.id,
      railKind: 'rails',
    });
    const strict = makefunPolicy({ self_fee_lamports_per_day: 0n });
    expect(failure(await judgeFeePayer({ ...input, policy: strict })).rule).toBe(
      'wallet_is_fee_payer',
    );
  });
});
