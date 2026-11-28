import { randomUUID } from 'node:crypto';
import { linkSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  parseUsdcAmount,
  TEXT_EFFECTS,
  type TextEffect,
  USDC_DECIMALS,
} from '@agentpay/solana/contract';
import type { GatePolicy, RelayPin, X402OriginPin } from '@agentpay/solana/gate';
import {
  BUILTIN_PUBLISHERS,
  isBuiltinPublisher,
  isLoopbackRailsOrigin,
  railsIdOf,
} from '@agentpay/solana/rails';
import { PRIORITY_FEE_MODES, type PriorityFeeMode } from '@agentpay/solana/rpc';
import { z } from 'zod';
import { WalletError } from './api.ts';
import { type UsdcOver, usdcOverText } from './window.ts';

/**
 * The owner's policy, `<AGENTPAY_HOME>/policy.json`, for every wallet and both engines. A file may
 * name only what it changes: a field it leaves out has its default, or, for the USDC limits and the
 * self-fee allowance, is no limit; `defaultPolicy()` is the whole file with none. USDC amounts are
 * decimal USDC strings ("25", "0.5"), lamports are integers.
 *
 * A default policy opens nothing that is closed today. Paying on Base, paying an x402 origin the
 * policy does not list and sending to an address it does not list need the operator's own budget:
 * `AGENTPAY_BUDGET_PER_CALL` and `AGENTPAY_BUDGET_PER_DAY` as today, or `budget` in the file.
 * Inside it they are open.
 *
 * A USDC limit exists only where someone wrote one: the wallet has no default USDC limit. Each of
 * the two stands alone: the file's `caps.per_tx_usdc` (or `caps.per_day_usdc`) when it writes it,
 * which the budget variables only narrow; else that number of the operator's budget (the budget
 * variables, which are the caps as they are with no file at all, and the file's `budget`); else
 * none, so a payment to a counterparty pinned with `agentpay rails add` has no such limit. No
 * number stands for "no limit": it is the setting's absence, null in `LoadedPolicy.caps`, the
 * gate's policy and the spend window. The file `wallet new` writes names no `caps`, so it never
 * clips a budget the operator already set.
 *
 * A Solana wallet pays its own network fees with no daily limit unless the owner writes
 * `self_fee_lamports_per_day`; `sol_cap_lamports` defaults to 10 000 000, which a first Make.fun
 * claim's rents and a bounty deposit's fit; 0 and 0 is the strict mode.
 *
 * A cap counts what it names: `caps` count the chain's USDC alone; any other mint is held for the
 * owner unless `solana.mint_caps` caps it; and what the wallet pays beyond network fees (rent it
 * funds, a System transfer a pinned program takes) counts against `solana.sol_per_day_lamports`,
 * 50 000 000 a day by default, beside `sol_cap_lamports`.
 *
 * `rails` is who the wallet trusts to publish rails: `publishers` lists the sites, beside those
 * agentpay ships, whose rails a first pin takes with nobody's word, and `accept` the owner's
 * acceptance of one widening update each, as `<id>@<version>#<digest>`: the digest names the one
 * file the entry accepts (`railsAcceptEntry` in rails-store.ts), and `status` prints the entry for
 * each held update. A listed loopback site may name a built-in publisher it stands in for
 * (`stands_in_for`), so a local Make.fun server can be pinned; on any other origin the file is
 * refused.
 *
 * Whose environment the budget variables come from decides what they may do. The MCP server's is
 * the `operator`'s: whoever set the agent up wrote it in the MCP config, and its budget opens and
 * stands in for limits as above. On the CLI it is the `caller`'s, and the caller is the agent:
 * there the variables only narrow (each limit is the smaller of the policy's, where it sets one, and
 * theirs) and open nothing, so Base pay, an unlisted x402 origin and a send to an unlisted address
 * need the file's own `budget`; and an RPC the environment names is used only when the file lists
 * it under `rpc` (or it is a built-in default).
 */

export const POLICY_FILE = 'policy.json';
export const POLICY_VERSION = 1;

/** The operator's budget variables, as the MCP server has always read them. */
export const BUDGET_ENV = {
  PER_CALL: 'AGENTPAY_BUDGET_PER_CALL',
  PER_DAY: 'AGENTPAY_BUDGET_PER_DAY',
} as const;

/**
 * Whose environment a policy is read under: `operator`, the MCP server's, set in its config by
 * whoever set the agent up; `caller`, the CLI's, which is the agent's own.
 */
export type EnvOwner = 'operator' | 'caller';

export const ENV_OWNERS: readonly EnvOwner[] = ['operator', 'caller'];

/** What every hold and refusal says of the policy file. */
export const OWNER_CHANGES = "the policy file is the wallet owner's to change";

/** The policy field that gives the operator a budget, as a hold names it. */
export function budgetField(path: string): string {
  return `budget.per_tx_usdc and budget.per_day_usdc in ${path}`;
}

/**
 * A setting of `capsSetBy`, `narrowedBy` or an operator budget's `from`, as a hold or a refusal
 * names it: a budget variable by what it is, never by its name, so no hold tells the agent which
 * variable to set; a file's field as it is.
 */
export function settingText(setting: string): string {
  if (setting === BUDGET_ENV.PER_CALL) return "the per-call budget in the operator's environment";
  if (setting === BUDGET_ENV.PER_DAY) return "the per-day budget in the operator's environment";
  return setting;
}

/**
 * What an operator's budget opens for a send, as a refusal names it. A recipient the
 * policy file lists needs no operator's budget, so a refusal of this `what` says so.
 */
export const UNLISTED_SEND = 'a send to a recipient the policy does not list';

/**
 * Who set the USDC limits a refusal names. `caps`: the limits every payment counts
 * against (`caps`, or what stands in for a number it does not write: the budget). `budget`: an
 * operator's budget that `what` must fit (`OperatorBudget.from`, in `path`), as
 * {@link UNLISTED_SEND} or "a payment on Base".
 */
export type UsdcLimitsSource =
  | { kind: 'caps'; loaded: Pick<LoadedPolicy, 'path' | 'capsFrom' | 'limitsSetBy'> }
  | { kind: 'budget'; from: readonly string[]; path: string; what: string };

/**
 * A USDC payment's refusal over the limits, the owner's step first so a reader that cuts the text
 * short keeps it: which settings, in which policy file, and that the file is the wallet owner's to
 * change, naming only the settings of the limits it is over; then the amount and every limit it is
 * over with its number (`usdcOverText`). A limit is only ever one someone wrote: where the file's
 * `caps` do not write it, the refusal names the budget that set it, or the environment's budget
 * that narrowed no limit to one; "budget" names only the owner's `budget` field and the operator's
 * budget. No command, no JSON, no variable (a budget variable is named by what it is).
 *
 * An operator's budget says whose each setting is: the file's `budget` the wallet owner's, in the
 * policy file; a budget in the operator's environment the operator's, in the environment the
 * signer runs in (the owner's file does not hold it). For {@link UNLISTED_SEND} with a budget from
 * the environment, the owner's own way is said too: a recipient the policy file lists needs none.
 */
export function usdcLimitsWhy(over: UsdcOver, source: UsdcLimitsSource): string {
  const both = over.overCall && over.overDay;
  if (source.kind === 'caps') {
    const { path, capsFrom, limitsSetBy } = source.loaded;
    const step = both
      ? `caps.per_tx_usdc and caps.per_day_usdc in ${path} set the USDC this wallet may send ` +
        'in one payment and in a day'
      : over.overCall
        ? `caps.per_tx_usdc in ${path} sets the USDC one payment may send`
        : `caps.per_day_usdc in ${path} sets the USDC this wallet may send in a day`;
    const limits = [
      ...(over.overCall ? [{ kind: 'per-payment', ...limitsSetBy.perTx }] : []),
      ...(over.overDay ? [{ kind: 'daily', ...limitsSetBy.perDay }] : []),
    ];
    const unwritten = limits.filter((limit) => !limit.setBy.includes(capsSetting(path)));
    const byBudget = unwritten.filter((limit) => limit.setBy.length > 0);
    const byEnvironment = unwritten.filter((limit) => limit.setBy.length === 0);
    let whose = '';
    if (byBudget.length > 0) {
      const settings = byBudget.flatMap((limit) => limit.setBy.map((s) => budgetText(s, path)));
      const by = [...new Set(settings)].join(' and ');
      whose =
        capsFrom === 'file'
          ? `; the policy file's caps set no ${kindsText(byBudget)} limit, so ${by} ` +
            `set ${byBudget.length === 1 ? 'it' : 'these'}`
          : `; the policy file sets no USDC limits, so ${by} set these`;
    }
    if (byEnvironment.length > 0) {
      whose +=
        `; the policy file sets no ${kindsText(byEnvironment)} limit, and the budget in this ` +
        `process's environment set ${byEnvironment.length === 1 ? 'it' : 'these'}`;
    }
    const narrowed = limits.some((limit) => limit.setBy.length > 0 && limit.narrowedBy !== null)
      ? "; the budget in this process's environment narrowed them"
      : '';
    return `${step}, and ${OWNER_CHANGES}${whose}${narrowed}: ${usdcOverText(over)}`;
  }
  const { from, path, what } = source;
  const named = from.flatMap((s) =>
    budgetSettings(s, path, over).map((text) => ({ text, env: isBudgetEnv(s) })),
  );
  const entries =
    named.length > 0
      ? named
      : from.map((s) => ({ text: budgetText(s, path), env: isBudgetEnv(s) }));
  const settings = entries.map((e) => e.text);
  const set = settings.length === 1 && !settings[0]?.includes(' and ') ? 'sets' : 'set';
  const inEnv = entries.filter((e) => e.env).length;
  const head = `${settings.join(' and ')} ${set} the operator's budget, which ${what} must fit`;
  if (inEnv === 0) return `${head}, and ${OWNER_CHANGES}: ${usdcOverText(over)}`;
  const operatorWay = "the operator's to change, in the environment the signer runs in";
  const ownerWay =
    what === UNLISTED_SEND
      ? `; a recipient the policy file lists needs no such budget, and ${OWNER_CHANGES}`
      : null;
  const whose =
    inEnv === entries.length
      ? `, and ${inEnv === 1 ? 'it is' : 'they are'} ${operatorWay}${ownerWay ?? ''}`
      : `; the ${inEnv === 1 ? 'one in the environment is' : 'ones in the environment are'} ` +
        `${operatorWay}${ownerWay ?? `, and ${OWNER_CHANGES}`}`;
  return `${head}${whose}: ${usdcOverText(over)}`;
}

/** Whether an operator's budget `from` entry is a budget variable (the operator's environment). */
function isBudgetEnv(setting: string): boolean {
  return setting === BUDGET_ENV.PER_CALL || setting === BUDGET_ENV.PER_DAY;
}

/** The limits a refusal names, by kind: `per-payment`, `daily`, or both. */
function kindsText(limits: readonly { kind: string }[]): string {
  return limits.map((limit) => limit.kind).join(' or ');
}

/** The `capsSetBy` entry of a limit the file's `caps` write. */
function capsSetting(path: string): string {
  return `caps in ${path}`;
}

/** A `capsSetBy` entry as a refusal names it: the file's `budget` by its fields. */
function budgetText(setting: string, path: string): string {
  return setting === `budget in ${path}` ? budgetField(path) : settingText(setting);
}

/** The settings of an operator's budget `from` names that `over` is over. */
function budgetSettings(setting: string, path: string, over: UsdcOver): string[] {
  if (setting === `budget in ${path}`) {
    const fields = [
      ...(over.overCall ? ['budget.per_tx_usdc'] : []),
      ...(over.overDay ? ['budget.per_day_usdc'] : []),
    ];
    return [`${fields.join(' and ')} in ${path}`];
  }
  if (setting === BUDGET_ENV.PER_CALL) return over.overCall ? [settingText(setting)] : [];
  if (setting === BUDGET_ENV.PER_DAY) return over.overDay ? [settingText(setting)] : [];
  return [settingText(setting)];
}

/**
 * The owner's USDC limits (`caps`), as decimal USDC strings. Each stands alone, and one the file
 * leaves out is no limit, unless a budget sets that number (see `loadPolicy`).
 */
export interface UsdcLimits {
  per_tx_usdc?: string;
  per_day_usdc?: string;
}

/** An operator's budget (`budget`): both numbers, as decimal USDC strings. */
export interface UsdcCaps {
  per_tx_usdc: string;
  per_day_usdc: string;
}

/** One mint's caps (`solana.mint_caps.<chain>.<mint>`), base units as decimal strings. */
export interface PolicyMintCap {
  per_tx: string;
  per_day: string;
}

/** A rails publisher the owner lists (`rails.publishers`): its rails `id`, origin and keys. */
export interface PolicyPublisher {
  /** The origin's hostname, as `example.com`. */
  id: string;
  /** `https://host[:port]`, or `http:` on loopback. */
  origin: string;
  /** Base58 Ed25519 keys its rails must be signed by; absent, the first fetch from `origin` sets them. */
  keys?: string[];
  /**
   * The id of a built-in publisher this site stands in for, as `make.fun`: taken only on a
   * loopback origin (`http://127.0.0.1`, `http://[::1]`, `http://localhost`, any port).
   * The site then counts as that publisher's party, so its texts may spell its id; nothing else
   * about it loosens. Only the owner writes it, here. What it risks: whoever serves that loopback
   * port can have this wallet sign that publisher's texts under the label its own file gives them,
   * so it is for a local server the owner runs, with a wallet made for testing.
   */
  stands_in_for?: string;
}

/**
 * `allowance` in the file: the gate's `GatePolicy.allowance`. The owner approved this wallet as the
 * delegate of `token_account` (owned by `owner`, of `mint`); the gate reads the chain for the rest.
 */
export interface PolicyAllowance {
  /** The token owner who approved: never this wallet, never a payment's fee payer. */
  owner: string;
  mint: string;
  /** The owner's token account the delegation is on (Token program). */
  token_account: string;
}

export interface PolicyFile {
  v: 1;
  /**
   * The USDC limits every payment counts against, each only where it is written;
   * a number it does not write is the operator's budget's, else none (see `loadPolicy`).
   */
  caps: UsdcLimits;
  /**
   * The operator's own budget, the file's twin of `AGENTPAY_BUDGET_*`: opens Base pay, x402 origins
   * the policy does not list and sends to unlisted addresses, inside it. Absent by default.
   */
  budget?: UsdcCaps;
  /** The owner's Solana payout wallets: a control text or a leg toward one is allowed. */
  payout_wallets: string[];
  solana: {
    /**
     * Lamports a day the wallet may pay as its own fee, over any rolling 24 h. Absent: no daily
     * limit on the fees it pays for itself.
     */
    self_fee_lamports_per_day?: number;
    /** The most lamports one transaction may take from the wallet, rent included. */
    sol_cap_lamports: number;
    /** Unlisted legs beside a pinned leg may total at most this share of the transaction. */
    unlisted_leg_bps: number;
    /** Mints allowed beyond the pinned rails' and the chain's USDC, by CAIP-2 chain. */
    mints: Record<string, string[]>;
    /**
     * The wallet's own RPC URL by CAIP-2 chain (`AGENTPAY_SOLANA_RPC_URL` wins over it): the owner's
     * RPC, which the owner-only reads take, is this, else the first URL `rpc` lists for the
     * chain, else the chain's public endpoint.
     */
    rpc: Record<string, string>;
    /**
     * Lamports the wallet may pay beyond network fees over any rolling 24 h: rent for accounts it
     * funds, a System transfer a pinned program takes. Default 50 000 000.
     */
    sol_per_day_lamports: number;
    /**
     * Caps on mints other than the chain's USDC, by CAIP-2 chain then mint, in the mint's base
     * units as decimal strings. A transfer of any other mint is held for the owner unless its mint
     * is named here; it never counts against `caps`.
     */
    mint_caps: Record<string, Record<string, PolicyMintCap>>;
    /**
     * How a payment or send the wallet builds sets its compute-unit price: `auto`, the default,
     * from the fees recent slots saw for the accounts it writes, inside the payee's or relay's cap
     * (10 000 micro-lamports a unit when it states none), the verifier's and 1% of the amount;
     * `fixed`, 1 micro-lamport a unit, which may not land under load.
     */
    priority_fee: PriorityFeeMode;
  };
  x402: {
    origins: X402OriginPin[];
    /** USDC a day the x402 origins the policy does not list may take before they are held. */
    unlisted_per_day_usdc: string;
  };
  /** Relays a 0-SOL send may use. */
  relays: RelayPin[];
  /** Owner addresses a send may pay without a hold. */
  send_to: string[];
  texts: {
    /** Held text effects the owner allowed. */
    allow_effects: TextEffect[];
  };
  rails: {
    /** Sites, beside agentpay's built-in publishers, whose rails pin by themselves on first use. */
    publishers: PolicyPublisher[];
    /** Widening rails updates the owner accepts, each as `<id>@<version>#<digest>`. */
    accept: string[];
  };
  /**
   * The delegate allowance: the owner's token account this wallet may pay x402 `exact`
   * from as its SPL delegate, once the owner signed an approve of this wallet in the owner's own
   * wallet (`agentpay allowance request` makes it, unsigned). How much is left is the chain's
   * (the account's delegated amount), never a figure kept here. Absent by default: the wallet pays
   * from its own token accounts only.
   */
  allowance?: PolicyAllowance;
  /**
   * The RPC URLs an environment may name, by CAIP-2 chain (`solana:<genesis>`, `eip155:<id>`):
   * where the caller's environment is the agent's (the CLI), `AGENTPAY_SOLANA_RPC_URL` and
   * `AGENTPAY_BASE_RPC_URL` are used only when the chain's list holds them (or, for Solana, it is
   * the chain's public endpoint or its `solana.rpc` URL). For a Solana chain with no `solana.rpc`,
   * its first URL is the owner's RPC. `wallet new` and `wallet import` write it from `--rpc` into a
   * home's first policy, since whoever makes the wallet is its first owner. Absent by default.
   */
  rpc?: Record<string, string[]>;
}

const BASE58 = '1-9A-HJ-NP-Za-km-z';
const solanaAddress = z
  .string()
  .regex(new RegExp(`^[${BASE58}]{32,44}$`), 'expected a base58 Solana address');
const solanaChain = z
  .string()
  .regex(new RegExp(`^solana:[${BASE58}]{32}$`), 'expected a Solana CAIP-2 id');
const usdc = z
  .string()
  .refine(
    (text) => parseUsdcAmount(text) !== null,
    'expected a USDC amount as a string, like "25" or "0.5" (at most 6 decimals)',
  );
const lamports = z.number().int().nonnegative();
const origin = z
  .string()
  .refine(isOrigin, 'expected an origin: https://host[:port], or http: on loopback, no path');
const httpUrl = z.string().refine((text) => {
  try {
    return ['http:', 'https:'].includes(new URL(text).protocol);
  } catch {
    return false;
  }
}, 'expected an http(s) URL');
/** A chain an `rpc` list names: Solana's CAIP-2, or an EVM chain's `eip155:<id>`. */
const rpcChain = z
  .string()
  .regex(
    new RegExp(`^(?:solana:[${BASE58}]{32}|eip155:[1-9][0-9]{0,15})$`),
    'expected a CAIP-2 id, as solana:<genesis> or eip155:<chain id>',
  );

/** A mint's base units as a decimal string ("1500000"): a mint may have more than 6 decimals. */
const BASE_UNITS = /^(0|[1-9]\d*)$/;
const baseUnits = z.string().regex(BASE_UNITS, 'expected base units as a decimal string');
const mintCap = z.strictObject({ per_tx: baseUnits, per_day: baseUnits }).refine(
  // Compared only once both read as base units: zod runs this beside the fields' own issues.
  (cap) =>
    !BASE_UNITS.test(String(cap.per_tx)) ||
    !BASE_UNITS.test(String(cap.per_day)) ||
    BigInt(cap.per_tx) <= BigInt(cap.per_day),
  { message: 'per_tx is above per_day', path: ['per_tx'] },
);

/**
 * `<rails id>@<version>#<digest>`, as `rails.accept` lists an update and `status` prints it: the
 * digest is the whole sha256 of the file as it came, 64 lowercase hex characters, so
 * an entry accepts the file the owner saw, never a label (a shorter digest lets whoever holds a
 * pinned rails key make two files one entry accepts). An entry without it is refused, so no entry
 * names a version alone.
 */
const RAILS_ACCEPT_ENTRY: RegExp =
  /^([a-z0-9][a-z0-9._-]{0,63})@([1-9][0-9]{0,15})#([0-9a-f]{64})$/;

/** Why an entry that is not `RAILS_ACCEPT_ENTRY`'s form is refused, naming the form it must take. */
const RAILS_ACCEPT_FORM =
  "expected <rails id>@<version>#<digest>, exactly as the wallet's status prints it beside a held " +
  'rails update (as example.com@2#9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08): ' +
  'the digest is the sha256 of the file as it came and names the one file the entry accepts, so ' +
  'an entry without it accepts nothing. The policy file does not load while it holds this entry, ' +
  'so no command of the wallet changes it: its owner takes the entry out by editing the file, and ' +
  'status then prints, beside the held update, the entry to list in its place';

const publisher = z
  .strictObject({
    id: z.string(),
    origin,
    keys: z.array(solanaAddress).min(1).optional(),
    stands_in_for: z.string().optional(),
  })
  .superRefine((p, ctx) => {
    if (isOrigin(p.origin) && railsIdOf(p.origin) !== p.id) {
      ctx.addIssue({
        code: 'custom',
        path: ['id'],
        message: `expected the origin's hostname, ${railsIdOf(p.origin)}`,
      });
    }
    if (BUILTIN_PUBLISHERS.some((b) => b.id === p.id || b.origin === p.origin)) {
      ctx.addIssue({
        code: 'custom',
        path: ['id'],
        message: `${p.id} is a publisher agentpay ships: list only others`,
      });
    }
    // Only a site on this machine may stand in for a built-in publisher.
    if (p.stands_in_for !== undefined) {
      if (!isLoopbackRailsOrigin(p.origin)) {
        ctx.addIssue({
          code: 'custom',
          path: ['stands_in_for'],
          message:
            `the entry ${p.id} is not on a loopback origin, and stands_in_for is taken only on ` +
            'http://127.0.0.1, http://[::1] or http://localhost (any port)',
        });
      }
      if (!isBuiltinPublisher(p.stands_in_for)) {
        ctx.addIssue({
          code: 'custom',
          path: ['stands_in_for'],
          message:
            `the entry ${p.id} names no publisher agentpay ships: expected one of ` +
            BUILTIN_PUBLISHERS.map((b) => b.id).join(', '),
        });
      }
    }
  });

const railsTrust = z
  .strictObject({
    publishers: z
      .array(publisher)
      .default(() => [])
      .refine(
        (list) => new Set(list.map((p) => p.id)).size === list.length,
        'lists a publisher twice',
      ),
    accept: z.array(z.string().regex(RAILS_ACCEPT_ENTRY, RAILS_ACCEPT_FORM)).default(() => []),
  })
  .prefault({});

/** Where both numbers are written, the per-payment one is not above the daily one. */
const capsFirstNotAboveDay = <T extends UsdcLimits>(schema: z.ZodType<T>) =>
  schema.refine(
    (caps) =>
      caps.per_tx_usdc === undefined ||
      caps.per_day_usdc === undefined ||
      (parseUsdcAmount(caps.per_tx_usdc) ?? 0n) <= (parseUsdcAmount(caps.per_day_usdc) ?? 0n),
    { message: 'per_tx_usdc is above per_day_usdc', path: ['per_tx_usdc'] },
  );

export const PolicySchema: z.ZodType<PolicyFile> = z.strictObject({
  v: z.literal(POLICY_VERSION, { error: `v: expected ${POLICY_VERSION}` }),
  // No default number: a limit left out is no limit.
  caps: capsFirstNotAboveDay(
    z.strictObject({ per_tx_usdc: usdc.optional(), per_day_usdc: usdc.optional() }),
  ).prefault({}),
  budget: capsFirstNotAboveDay(
    z.strictObject({ per_tx_usdc: usdc, per_day_usdc: usdc }),
  ).optional(),
  payout_wallets: z.array(solanaAddress).default(() => []),
  solana: z
    .strictObject({
      self_fee_lamports_per_day: lamports.optional(),
      sol_cap_lamports: lamports.default(10_000_000),
      unlisted_leg_bps: z.number().int().min(0).max(10_000).default(2_500),
      mints: z.record(solanaChain, z.array(solanaAddress)).default(() => ({})),
      rpc: z.record(solanaChain, httpUrl).default(() => ({})),
      sol_per_day_lamports: lamports.default(50_000_000),
      mint_caps: z.record(solanaChain, z.record(solanaAddress, mintCap)).default(() => ({})),
      priority_fee: z.enum(PRIORITY_FEE_MODES).default('auto'),
    })
    .prefault({}),
  x402: z
    .strictObject({
      origins: z
        .array(
          z.strictObject({
            origin,
            network: solanaChain,
            pay_to: solanaAddress,
            fee_payer: solanaAddress,
          }),
        )
        .default(() => []),
      unlisted_per_day_usdc: usdc.default('0'),
    })
    .prefault({}),
  relays: z
    .array(z.strictObject({ origin, fee_payer: solanaAddress, fee_to: solanaAddress }))
    .default(() => []),
  send_to: z.array(solanaAddress).default(() => []),
  texts: z
    .strictObject({ allow_effects: z.array(z.enum(TEXT_EFFECTS)).default(() => []) })
    .prefault({}),
  rails: railsTrust,
  allowance: z
    .strictObject({ owner: solanaAddress, mint: solanaAddress, token_account: solanaAddress })
    .refine((a) => a.token_account !== a.owner && a.token_account !== a.mint, {
      message: "expected the owner's token account, not the owner or the mint",
      path: ['token_account'],
    })
    .optional(),
  rpc: z.record(rpcChain, z.array(httpUrl).min(1)).optional(),
});

/** The whole policy with nothing changed. */
export function defaultPolicy(): PolicyFile {
  return PolicySchema.parse({ v: POLICY_VERSION });
}

/** Checks a policy object, as `loadPolicy` does a file's; `where` names it in the refusal. */
export function parsePolicy(json: unknown, where: string): PolicyFile {
  const parsed = PolicySchema.safeParse(json);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map(
    (issue) => `${issue.path.join('.') || 'policy'}: ${issue.message}`,
  );
  throw new WalletError('POLICY_INVALID', `${where} is not a v1 policy (${issues.join('; ')})`);
}

/** A policy as its file's text: indented for the owner to read and edit. */
export function formatPolicy(policy: PolicyFile): string {
  return `${JSON.stringify(PolicySchema.parse(policy), null, 2)}\n`;
}

export function policyPath(home: string): string {
  return join(home, POLICY_FILE);
}

/**
 * USDC units of the limits every payment counts against; null is no limit: nobody wrote that
 * number.
 */
export interface Caps {
  perTxUsdc: bigint | null;
  perDayUsdc: bigint | null;
}

/** An operator's own budget, in USDC units: both numbers are always set. */
export interface OperatorBudget {
  perTxUsdc: bigint;
  perDayUsdc: bigint;
  /** Where it was set: the variables and `budget` in the file, each narrowing the other. */
  from: string[];
}

/**
 * Who set the caps in force: `file`, the policy file's `caps`, which write one
 * or both numbers (the budget variables only narrow them; a number they do not write is the
 * budget's, as below); `budget`, the operator's budget (the variables, or `budget` in a file that
 * names no `caps`; for a `caller`, only the file's `budget`); `none`, nobody, so
 * a payment has no USDC limit but what the caller's environment narrowed it to (`narrowedBy`).
 */
export type CapsFrom = 'file' | 'budget' | 'none';

/** Who set one USDC limit in force: only ever a setting someone wrote. */
export interface LimitSetBy {
  /** The settings that set it, as `capsSetBy` names them; empty when nobody did. */
  setBy: string[];
  /** The budget variable that narrowed it (or, with nothing set, made it), else null. */
  narrowedBy: string | null;
}

/** The policy in force: the file (or the defaults) with the operator's budget variables applied. */
export interface LoadedPolicy {
  path: string;
  /** False when there is no file and `file` is `defaultPolicy()`. */
  exists: boolean;
  /** The file, every field it leaves out filled with its default (a USDC limit has none). */
  file: PolicyFile;
  /** What every payment counts against; a limit nobody set is null. */
  caps: Caps;
  /** Which of the three cases set `caps`. */
  capsFrom: CapsFrom;
  /**
   * The settings that set `caps`: `caps in <path>`, the budget variables or `budget in <path>`;
   * empty when nobody set a number.
   */
  capsSetBy: string[];
  /**
   * The budget variables that narrowed `caps` below what set them (or set a limit where nobody
   * had): with `capsFrom` `file`, and for a `caller` whatever set them.
   */
  narrowedBy: string[];
  /** Who set each limit, for a refusal that names it (`usdcLimitsWhy`). */
  limitsSetBy: { perTx: LimitSetBy; perDay: LimitSetBy };
  /**
   * The operator's own budget, inside `caps`, or null for none. It opens Base pay (none keeps
   * Base's `CONFIG` error), x402 origins the policy does not list (`toGatePolicy` folds it into
   * `x402.unlisted_per_day_usdc`) and sends to addresses the policy does not list (the send
   * operation reads it; the gate's policy has no field for it). For a `caller` it is only ever the
   * file's `budget`, narrowed by the variables.
   */
  operator: OperatorBudget | null;
  /**
   * With no operator budget: the settings that set one, as `status` and `policy show` print them.
   * A hold or a refusal names {@link budgetField} instead, the owner's field.
   */
  operatorNeeds: string | null;
}

/**
 * The policy in force under `home`: `policy.json` checked against the schema (a file that does not
 * parse is `POLICY_INVALID`, never the defaults), or `defaultPolicy()` when there is none, with
 * `AGENTPAY_BUDGET_*` from `env` applied as `owner` allows.
 *
 * Each USDC limit stands alone, the per-payment one and the daily one:
 *
 * `operator`: a number the file's `caps` write is the limit, and its variable only
 * narrows it. A number they do not write (no file, or one that names no `caps`, or only the other
 * number) is the operator's budget's, where it sets one: its variable, and `budget` in the file,
 * the lower of the two where both are. With neither, there is no such limit, and no operator
 * budget.
 *
 * `caller`, the default, since a reader that does not say whose environment it holds gets the
 * narrower reading: each limit is the file's `caps`, else its `budget`, else none, and the
 * variables only narrow it (a variable set where there is none is the limit); the operator's budget
 * is the file's `budget` alone. The variables open nothing.
 *
 * Where both limits are set, the per-payment one is held to the daily one. A malformed variable,
 * or a per-call above the per-day, is `CONFIG`.
 */
export function loadPolicy(
  home: string,
  env: Readonly<Record<string, string | undefined>>,
  owner: EnvOwner = 'caller',
): LoadedPolicy {
  const path = policyPath(home);
  const perCallEnv = envUsdc(env, BUDGET_ENV.PER_CALL, 'per-call');
  const perDayEnv = envUsdc(env, BUDGET_ENV.PER_DAY, 'per-day');
  if (perCallEnv !== undefined && perDayEnv !== undefined && perCallEnv > perDayEnv) {
    throw new WalletError(
      'CONFIG',
      "the per-call budget in this process's environment is above its per-day budget",
    );
  }

  const read = readPolicy(path);
  const file = read ?? defaultPolicy();
  const exists = read !== undefined;
  const fileBudget =
    file.budget === undefined
      ? undefined
      : { perTx: usdcUnits(file.budget.per_tx_usdc), perDay: usdcUnits(file.budget.per_day_usdc) };

  const perTx = limitOf(owner, path, {
    written: file.caps.per_tx_usdc,
    variable: BUDGET_ENV.PER_CALL,
    env: perCallEnv,
    budget: fileBudget?.perTx,
  });
  const perDay = limitOf(owner, path, {
    written: file.caps.per_day_usdc,
    variable: BUDGET_ENV.PER_DAY,
    env: perDayEnv,
    budget: fileBudget?.perDay,
  });
  const setBy = new Set([...perTx.setBy, ...perDay.setBy]);
  const capsSetBy = [
    capsSetting(path),
    BUDGET_ENV.PER_CALL,
    BUDGET_ENV.PER_DAY,
    `budget in ${path}`,
  ].filter((setting) => setBy.has(setting));
  const narrowedBy = [perTx.narrowedBy, perDay.narrowedBy].filter((v): v is string => v !== null);
  const namesCaps = file.caps.per_tx_usdc !== undefined || file.caps.per_day_usdc !== undefined;
  const capsFrom: CapsFrom = namesCaps ? 'file' : capsSetBy.length > 0 ? 'budget' : 'none';
  const caps: Caps = {
    perTxUsdc:
      perTx.units === null || perDay.units === null ? perTx.units : min(perTx.units, perDay.units),
    perDayUsdc: perDay.units,
  };

  const budgets: OperatorBudget[] = [];
  if (owner === 'operator' && perCallEnv !== undefined && perDayEnv !== undefined) {
    budgets.push({
      perTxUsdc: perCallEnv,
      perDayUsdc: perDayEnv,
      from: [BUDGET_ENV.PER_CALL, BUDGET_ENV.PER_DAY],
    });
  }
  if (fileBudget !== undefined) {
    budgets.push({
      perTxUsdc: fileBudget.perTx,
      perDayUsdc: fileBudget.perDay,
      from: [`budget in ${path}`],
    });
  }
  const operator =
    budgets.length === 0
      ? null
      : budgets.reduce((a, b) => ({
          perTxUsdc: min(a.perTxUsdc, b.perTxUsdc),
          perDayUsdc: min(a.perDayUsdc, b.perDayUsdc),
          from: [...a.from, ...b.from],
        }));
  if (operator !== null) {
    // Held inside the caps, where they set a number.
    if (caps.perDayUsdc !== null) operator.perDayUsdc = min(operator.perDayUsdc, caps.perDayUsdc);
    operator.perTxUsdc = min(
      operator.perTxUsdc,
      operator.perDayUsdc,
      ...(caps.perTxUsdc === null ? [] : [caps.perTxUsdc]),
    );
  }

  return {
    path,
    exists,
    file,
    caps,
    capsFrom,
    capsSetBy,
    narrowedBy,
    limitsSetBy: {
      perTx: { setBy: perTx.setBy, narrowedBy: perTx.narrowedBy },
      perDay: { setBy: perDay.setBy, narrowedBy: perDay.narrowedBy },
    },
    operator,
    operatorNeeds:
      operator === null
        ? owner === 'operator'
          ? operatorNeeds(path, perCallEnv, perDayEnv)
          : `${budgetField(path)}, which only the wallet owner sets: on the command line ` +
            'the budget variables only narrow'
        : null,
  };
}

/**
 * One USDC limit as `loadPolicy` reads it: the number the file's `caps` write,
 * else, for the `operator`, the lower of its budget variable and the file's `budget` where either
 * is set, and for a `caller` the file's `budget`; else none. The variable then only narrows it: a
 * `caller`'s always, the `operator`'s where the file wrote the number (otherwise it set it).
 */
function limitOf(
  owner: EnvOwner,
  path: string,
  limit: {
    written: string | undefined;
    variable: string;
    env: bigint | undefined;
    budget: bigint | undefined;
  },
): { units: bigint | null; setBy: string[]; narrowedBy: string | null } {
  const { written, variable, env, budget } = limit;
  const budgetSetting = `budget in ${path}`;
  let units: bigint | null;
  const setBy: string[] = [];
  if (written !== undefined) {
    units = usdcUnits(written);
    setBy.push(capsSetting(path));
  } else if (owner === 'operator') {
    // Nobody wrote it: the operator's budget is the limit, number by number.
    units = lowestSet(env, budget) ?? null;
    if (env !== undefined) setBy.push(variable);
    if (budget !== undefined) setBy.push(budgetSetting);
    return { units, setBy, narrowedBy: null };
  } else {
    // The caller's variables never set a limit the owner's file could.
    units = budget ?? null;
    if (budget !== undefined) setBy.push(budgetSetting);
  }
  if (env !== undefined && (units === null || env < units)) {
    return { units: env, setBy, narrowedBy: variable };
  }
  return { units, setBy, narrowedBy: null };
}

/** The file `ensurePolicy` writes: every field at its default, and no `caps` to clip a budget. */
export const DEFAULT_POLICY_TEXT: string = `${JSON.stringify({ v: POLICY_VERSION }, null, 2)}\n`;

/**
 * Writes {@link DEFAULT_POLICY_TEXT}, or the `first` policy given, to `<home>/policy.json` when
 * there is no file, atomically: a file that appears meanwhile is kept, and a file already there is
 * never touched. True when it wrote one. The default names no `caps`, so no USDC limit applies but
 * a budget someone set. A `first` that is not a v1 policy is `POLICY_INVALID`, and
 * nothing is written.
 */
export function ensurePolicy(home: string, first?: PolicyJson): boolean {
  const path = policyPath(home);
  let text = DEFAULT_POLICY_TEXT;
  if (first !== undefined) {
    parsePolicy(first, 'the first policy');
    text = firstPolicyText(first);
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: 'wx' });
  try {
    linkSync(tmp, path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') return false;
    throw new WalletError('POLICY_INVALID', `${path}: ${(error as Error).message}`);
  } finally {
    unlinkSync(tmp);
  }
}

/** The text {@link ensurePolicy} writes for a `first` policy. */
function firstPolicyText(first: PolicyJson): string {
  return `${JSON.stringify(first, null, 2)}\n`;
}

/**
 * Removes the policy {@link ensurePolicy} wrote from `first`, when the file still holds exactly
 * that text: what a maker reserved before making a key is taken back when the key is not made. A
 * file anyone changed since is kept. True when it removed it.
 */
export function releaseFirstPolicy(home: string, first: PolicyJson): boolean {
  const path = policyPath(home);
  try {
    if (readFileSync(path, 'utf8') !== firstPolicyText(first)) return false;
    unlinkSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new WalletError('POLICY_INVALID', `${path}: ${(error as Error).message}`);
  }
}

/**
 * The first policy of a home whose maker named RPC URLs (`--rpc` at `wallet new` or `wallet
 * import`): the defaults, with `urls` under `rpc[chain]` and, for a Solana
 * chain, the first of them as `solana.rpc[chain]`. `chain` is a CAIP-2 id. A URL that is not
 * http(s) is `USAGE`, never repeating it (an RPC URL may hold a provider's key).
 */
export function firstPolicyWithRpc(chain: string, urls: readonly string[]): PolicyJson {
  const listed = urls.map((url) => url.trim());
  const [first] = listed;
  if (first === undefined) throw new WalletError('USAGE', '--rpc takes an RPC URL');
  if (!listed.every((url) => httpUrl.safeParse(url).success)) {
    throw new WalletError('USAGE', 'an --rpc given is not an http(s) URL');
  }
  if (!rpcChain.safeParse(chain).success) {
    throw new WalletError(
      'USAGE',
      `--rpc names an RPC for ${chain}, and the policy's rpc field takes a CAIP-2 id, as ` +
        'solana:<genesis> or eip155:<chain id>',
    );
  }
  const json: PolicyJson = { v: POLICY_VERSION, rpc: { [chain]: [...new Set(listed)] } };
  if (solanaChain.safeParse(chain).success) json.solana = { rpc: { [chain]: first } };
  return json;
}

// ---------------------------------------------------------------------------------------------
// The owner's writes: each re-checks the whole file and replaces it atomically.

/** The policy file as JSON, before the schema fills its defaults. */
export type PolicyJson = Record<string, unknown>;

/**
 * Changes `<home>/policy.json` as the owner would edit it: `change` gets the file's own JSON (or
 * `{ "v": 1 }` when there is none), so a field the file leaves out stays out and keeps its
 * meaning (a limit it does not write is still the budget's, or none). The result is
 * checked against the schema and written to a temporary file that replaces the policy in one
 * rename (mode 0600). A file that does not parse before the change is `POLICY_INVALID`; a change
 * that leaves it invalid is `USAGE`, naming the field, and nothing is written. Answers the policy
 * as written, every default filled.
 */
export function updatePolicy(home: string, change: (json: PolicyJson) => void): PolicyFile {
  const path = policyPath(home);
  const json = readPolicyJson(path);
  parsePolicy(json, path);
  change(json);
  const checked = PolicySchema.safeParse(json);
  if (!checked.success) {
    const issues = checked.error.issues.map(
      (issue) => `${issue.path.join('.') || 'policy'}: ${issue.message}`,
    );
    throw new WalletError('USAGE', `the change leaves ${path} invalid (${issues.join('; ')})`);
  }
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    writeFileSync(tmp, `${JSON.stringify(json, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(tmp, path);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {
      // Renamed already, or never written.
    }
    throw new WalletError('POLICY_INVALID', `${path}: ${(error as Error).message}`);
  }
  return checked.data;
}

/** A segment of a `policy set` key: a field name, or a CAIP-2 chain id under `solana.mints`. */
const KEY_SEGMENT = /^[A-Za-z0-9_:-]+$/;
const FORBIDDEN_SEGMENTS = new Set(['__proto__', 'prototype', 'constructor']);

/**
 * `policy set <key> <value>`: sets the field at the dotted `key` (`caps.per_tx_usdc`,
 * `solana.unlisted_leg_bps`, `x402.unlisted_per_day_usdc`, `send_to`, …) to `value`, making the
 * objects on the way; `undefined` removes the field, so its default applies again (a USDC limit's
 * or the self-fee allowance's absence is no limit). The schema is
 * re-checked (`USAGE` naming the field when the value does not fit) and the file replaced
 * atomically (see {@link updatePolicy}).
 */
export function setPolicy(home: string, key: string, value: unknown): PolicyFile {
  const segments = key.split('.');
  if (segments.some((s) => !KEY_SEGMENT.test(s) || FORBIDDEN_SEGMENTS.has(s))) {
    throw new WalletError('USAGE', `${key} is not a policy field, as caps.per_tx_usdc`);
  }
  const last = segments.pop() as string;
  return updatePolicy(home, (json) => {
    let at: PolicyJson = json;
    for (const [i, segment] of segments.entries()) {
      const next = Object.hasOwn(at, segment) ? at[segment] : undefined;
      if (next === undefined) {
        const made: PolicyJson = {};
        at[segment] = made;
        at = made;
      } else if (typeof next === 'object' && next !== null && !Array.isArray(next)) {
        at = next as PolicyJson;
      } else {
        throw new WalletError(
          'USAGE',
          `${segments.slice(0, i + 1).join('.')} is not an object, so ${key} cannot be set`,
        );
      }
    }
    if (value === undefined) delete at[last];
    else at[last] = value;
  });
}

/**
 * `policy payout add <address>`: the owner's payout wallet, to `payout_wallets`. False when it is
 * listed already (nothing is written).
 */
export function addPayout(home: string, address: string): boolean {
  let added = false;
  const current = loadPolicy(home, {}).file.payout_wallets;
  if (current.includes(address)) return false;
  updatePolicy(home, (json) => {
    const list = Array.isArray(json.payout_wallets) ? (json.payout_wallets as unknown[]) : [];
    if (!list.includes(address)) {
      json.payout_wallets = [...list, address];
      added = true;
    }
  });
  return added;
}

/**
 * `policy payout remove <address>`: drops it from `payout_wallets`. False when it is not listed
 * (nothing is written).
 */
export function removePayout(home: string, address: string): boolean {
  let removed = false;
  if (!loadPolicy(home, {}).file.payout_wallets.includes(address)) return false;
  updatePolicy(home, (json) => {
    const list = Array.isArray(json.payout_wallets) ? (json.payout_wallets as unknown[]) : [];
    if (list.includes(address)) {
      json.payout_wallets = list.filter((each) => each !== address);
      removed = true;
    }
  });
  return removed;
}

/**
 * Pins an x402 origin with its network, payee and fee payer in `x402.origins` (an owner's
 * approval of the origin). False when that exact pin is there already.
 */
export function pinX402Origin(home: string, pin: X402OriginPin): boolean {
  let pinned = false;
  updatePolicy(home, (json) => {
    const x402 =
      typeof json.x402 === 'object' && json.x402 !== null && !Array.isArray(json.x402)
        ? (json.x402 as PolicyJson)
        : {};
    const origins = Array.isArray(x402.origins) ? (x402.origins as unknown[]) : [];
    const same = (each: unknown) => {
      const o = each as Partial<X402OriginPin> | null;
      return (
        o !== null &&
        typeof o === 'object' &&
        o.origin === pin.origin &&
        o.network === pin.network &&
        o.pay_to === pin.pay_to &&
        o.fee_payer === pin.fee_payer
      );
    };
    if (origins.some(same)) return;
    x402.origins = [
      ...origins,
      { origin: pin.origin, network: pin.network, pay_to: pin.pay_to, fee_payer: pin.fee_payer },
    ];
    json.x402 = x402;
    pinned = true;
  });
  return pinned;
}

/** The file's JSON object, `{ "v": 1 }` when there is none; anything unreadable is `POLICY_INVALID`. */
function readPolicyJson(path: string): PolicyJson {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { v: POLICY_VERSION };
    throw new WalletError('POLICY_INVALID', `${path}: ${(error as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new WalletError('POLICY_INVALID', `${path} is not JSON: ${(error as Error).message}`);
  }
  if (typeof json !== 'object' || json === null || Array.isArray(json)) {
    throw new WalletError('POLICY_INVALID', `${path} is not a JSON object`);
  }
  return json as PolicyJson;
}

/**
 * The Solana slice the gate judges against (`@agentpay/solana/gate`'s `GatePolicy`), in code units.
 * The caps are the narrowed ones, null where nobody set one; an operator budget
 * opens unlisted x402 origins inside it, so the unlisted allowance is the larger of the file's and
 * the operator's day, never above a day cap that is set.
 */
export function toGatePolicy(policy: LoadedPolicy): GatePolicy {
  const { file, caps, operator } = policy;
  const unlisted = max(usdcUnits(file.x402.unlisted_per_day_usdc), operator?.perDayUsdc ?? 0n);
  return {
    self_fee_lamports_per_day: selfFeeAllowance(file),
    sol_cap_lamports: BigInt(file.solana.sol_cap_lamports),
    unlisted_leg_bps: file.solana.unlisted_leg_bps,
    mints: file.solana.mints,
    payout_wallets: file.payout_wallets,
    x402: {
      origins: file.x402.origins,
      unlisted_per_day_usdc: caps.perDayUsdc === null ? unlisted : min(unlisted, caps.perDayUsdc),
    },
    relays: file.relays,
    send_to: file.send_to,
    text_allow_effects: file.texts.allow_effects,
    per_tx_usdc: caps.perTxUsdc,
    per_day_usdc: caps.perDayUsdc,
    ...gateMintCaps(file),
    ...(file.allowance === undefined ? {} : { allowance: { ...file.allowance } }),
  };
}

/**
 * Lamports a day the wallet may pay as its own fee (`solana.self_fee_lamports_per_day`), or null
 * for no daily limit, where the owner wrote none.
 */
export function selfFeeAllowance(file: PolicyFile): bigint | null {
  const lamports = file.solana.self_fee_lamports_per_day;
  return lamports === undefined ? null : BigInt(lamports);
}

/** The file's `solana.mint_caps` in code units, left out of the gate's policy when it names none. */
function gateMintCaps(file: PolicyFile): Pick<GatePolicy, 'mint_caps'> {
  const chains = Object.entries(file.solana.mint_caps).filter(
    ([, mints]) => Object.keys(mints).length > 0,
  );
  if (chains.length === 0) return {};
  return {
    mint_caps: Object.fromEntries(
      chains.map(([chain, mints]) => [
        chain,
        Object.fromEntries(
          Object.entries(mints).map(([mint, cap]) => [
            mint,
            { per_tx: BigInt(cap.per_tx), per_day: BigInt(cap.per_day) },
          ]),
        ),
      ]),
    ),
  };
}

/**
 * The spend window's caps on mints other than the chain's USDC for `chain`, by mint:
 * `solana.mint_caps.<chain>` in base units, as the window's options name them.
 */
export function mintCapsFor(
  file: PolicyFile,
  chain: string,
): Record<string, { perCall: bigint; perDay: bigint }> {
  return Object.fromEntries(
    Object.entries(file.solana.mint_caps[chain] ?? {}).map(([mint, cap]) => [
      mint,
      { perCall: BigInt(cap.per_tx), perDay: BigInt(cap.per_day) },
    ]),
  );
}

/**
 * Whether the owner's file lists `url` as an RPC for `chain` (CAIP-2): in
 * `rpc[chain]`, or as the chain's own `solana.rpc` URL. URLs compare as parsed, so
 * `https://rpc.example` and `https://rpc.example/` are one.
 */
export function rpcListed(file: PolicyFile, chain: string, url: string): boolean {
  const listed = [...(file.rpc?.[chain] ?? []), file.solana.rpc[chain]];
  return listed.some((each) => each !== undefined && sameUrl(each, url));
}

/** Two URLs that parse to the same href; a text that does not parse matches nothing. */
export function sameUrl(a: string, b: string): boolean {
  try {
    return new URL(a.trim()).href === new URL(b.trim()).href;
  } catch {
    return false;
  }
}

/** The file's policy, undefined when there is none; anything unreadable is `POLICY_INVALID`. */
function readPolicy(path: string): PolicyFile | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw new WalletError('POLICY_INVALID', `${path}: ${(error as Error).message}`);
  }
  let json: unknown;
  try {
    json = JSON.parse(text);
  } catch (error) {
    throw new WalletError('POLICY_INVALID', `${path} is not JSON: ${(error as Error).message}`);
  }
  return parsePolicy(json, path);
}

function operatorNeeds(
  path: string,
  perCall: bigint | undefined,
  perDay: bigint | undefined,
): string {
  const both = `${BUDGET_ENV.PER_CALL} and ${BUDGET_ENV.PER_DAY}`;
  const file = `budget.per_tx_usdc and budget.per_day_usdc in ${path}`;
  if (perCall !== undefined) {
    return `${BUDGET_ENV.PER_DAY} is not set (${BUDGET_ENV.PER_CALL} is): set both, or ${file}`;
  }
  if (perDay !== undefined) {
    return `${BUDGET_ENV.PER_CALL} is not set (${BUDGET_ENV.PER_DAY} is): set both, or ${file}`;
  }
  return `set ${both}, or ${file}`;
}

/** The pattern the budget variables have always taken: decimal dollars, 6 places at most. */
const ENV_USDC = /^\$?(\d+)(?:\.(\d{1,6}))?$/;

/**
 * A budget variable's USDC units, or undefined when it is not set. A refusal names it by what it
 * is, the environment's `per-call` or `per-day` budget, never by its name or its value: no
 * refusal spells a variable for its reader to set.
 */
function envUsdc(
  env: Readonly<Record<string, string | undefined>>,
  name: string,
  what: 'per-call' | 'per-day',
): bigint | undefined {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === '') return undefined;
  const match = ENV_USDC.exec(raw);
  if (match === null) {
    throw new WalletError(
      'CONFIG',
      `the ${what} budget in this process's environment is not a decimal USDC amount like 0.25`,
    );
  }
  const [, whole = '0', fraction = ''] = match;
  return BigInt(whole) * 10n ** BigInt(USDC_DECIMALS) + BigInt(fraction.padEnd(USDC_DECIMALS, '0'));
}

/** A USDC string the schema already checked. */
function usdcUnits(text: string): bigint {
  const units = parseUsdcAmount(text);
  if (units === null) throw new WalletError('POLICY_INVALID', `${text} is not a USDC amount`);
  return units;
}

/** `Math.min` for bigints, which it does not take. */
function min(first: bigint, ...rest: bigint[]): bigint {
  let least = first;
  for (const value of rest) if (value < least) least = value;
  return least;
}

/** The lowest of the values that are set, or undefined when none is. */
function lowestSet(...values: (bigint | undefined)[]): bigint | undefined {
  let least: bigint | undefined;
  for (const value of values)
    if (value !== undefined && (least === undefined || value < least)) least = value;
  return least;
}

/** `Math.max` for bigints. */
function max(first: bigint, ...rest: bigint[]): bigint {
  let most = first;
  for (const value of rest) if (value > most) most = value;
  return most;
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);

function isOrigin(text: string): boolean {
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return false;
  }
  if (url.origin !== text) return false;
  return url.protocol === 'https:' || (url.protocol === 'http:' && LOOPBACK.has(url.hostname));
}
