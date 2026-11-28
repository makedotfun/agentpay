import { isRailsOrigin, type RailsPayload } from './schema.ts';

/**
 * Who may speak for an origin, and which pinned rails an origin selects. A rails file
 * speaks only for its own origins: the wallet judges a text or a transaction against the rails
 * of the origin it comes from, and a first pin needs nobody only for a publisher agentpay ships
 * ({@link BUILTIN_PUBLISHERS}) or the owner lists in `policy.json` (`rails.publishers`).
 *
 * A loopback site the owner lists may stand in for a built-in publisher (`stands_in_for`): it then
 * counts as that publisher's party ({@link sameParty}), so a local Make.fun server's file may spell
 * `make.fun` in its texts. Nothing else about it loosens.
 *
 * Pure: the store (`@agentpay/wallet`) reads the policy and the files; this module only answers.
 */

/** A rails publisher: the rails `id` it publishes, the origin it serves them from, its keys. */
export interface RailsPublisher {
  /** The rails `id`: the origin's hostname, as `make.fun`. */
  id: string;
  /** `https://host[:port]` (or `http:` on loopback, for an owner-listed test origin). */
  origin: string;
  /**
   * The base58 Ed25519 keys a rails file of this publisher must be signed by. Empty means none is
   * on record yet: the first file fetched over TLS from exactly `origin` sets them.
   */
  keys: readonly string[];
  /**
   * The built-in publisher an owner-listed loopback site stands in for, as
   * {@link standsInFor} answers it; absent for everyone else.
   */
  stands_in_for?: string;
}

/** A publisher as the owner lists it under `rails.publishers` in `policy.json`. */
export interface ListedPublisher {
  id: string;
  origin: string;
  keys?: readonly string[];
  /**
   * The id of a built-in publisher this site stands in for, as `make.fun`: taken only on a loopback
   * origin (see {@link standsInFor}).
   */
  stands_in_for?: string;
}

/**
 * Make.fun's rails signing key (base58 Ed25519): the one key that signs the rails files of both of
 * its sites, which are one party.
 */
export const MAKE_FUN_RAILS_KEY = '4aWJJTN9MGWE8Hbjw9SFC46EoM1aZbM7Aptt8TyvQpnq';

/**
 * The publishers agentpay ships: Make.fun's site and its dev site (`dev.make.fun`, where agents
 * test on devnet). Both are one party, so either may carry the other's id in its texts (Make.fun's
 * message headers, as `make.fun entry v1`, are the same on both).
 *
 * agentpay ships Make.fun's rails key for both sites ({@link MAKE_FUN_RAILS_KEY}), so every rails
 * file for them, the first pin included, is taken only signed by that key alone: a file a hijacked
 * host or a mis-issued certificate serves from a Make.fun origin is refused before the wallet
 * trusts a word of it, rather than setting the keys at first fetch. And an update that adds what
 * the wallet signs for on a program's word applies by itself when that key signed it, as one under
 * a key the owner lists would, instead of waiting for each wallet's owner.
 */
export const BUILTIN_PUBLISHERS: readonly RailsPublisher[] = [
  { id: 'make.fun', origin: 'https://make.fun', keys: [MAKE_FUN_RAILS_KEY] },
  { id: 'dev.make.fun', origin: 'https://dev.make.fun', keys: [MAKE_FUN_RAILS_KEY] },
];

/**
 * `value` as a rails origin, as `URL.origin` writes it (`https://host[:port]`, or `http:` on
 * loopback; one trailing `/` allowed); null for anything else (a path, a query, credentials,
 * another scheme).
 */
export function railsOriginOf(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin === 'null' || url.href !== `${url.origin}/`) return null;
  return isRailsOrigin(url.origin) ? url.origin : null;
}

/** The rails `id` an origin publishes under: its hostname (`make.fun` for `https://make.fun`). */
export function railsIdOf(origin: string): string {
  return new URL(origin).hostname;
}

/** True for a publisher agentpay ships. */
export function isBuiltinPublisher(id: string): boolean {
  return BUILTIN_PUBLISHERS.some((p) => p.id === id);
}

/**
 * True when `origin` is a loopback site: an `http:` rails origin, which {@link railsOriginOf} (and
 * the rails schema's `isRailsOrigin`) take only on `127.0.0.1`, `[::1]` or `localhost`, any port.
 */
export function isLoopbackRailsOrigin(origin: string): boolean {
  return railsOriginOf(origin)?.startsWith('http:') === true;
}

/**
 * The built-in publisher an owner-listed one stands in for, or null. Only an entry
 * on a loopback origin, whose id is that origin's hostname, naming a publisher agentpay ships,
 * stands in for it: the policy refuses any other `stands_in_for`, and this answers null for one
 * that reached it some other way. A remote site never speaks Make.fun's words.
 */
export function standsInFor(p: ListedPublisher): string | null {
  const named = p.stands_in_for;
  if (named === undefined || !isBuiltinPublisher(named)) return null;
  if (!isLoopbackRailsOrigin(p.origin) || railsIdOf(p.origin) !== p.id) return null;
  return named;
}

/**
 * The registrable name of a built-in publisher's host: its last two labels (`make.fun` for
 * `dev.make.fun`). Only ever taken of built-ins, whose names agentpay chooses.
 */
function registrableName(host: string): string {
  return host.split('.').slice(-2).join('.');
}

/**
 * The party publisher `id` speaks for: a built-in's registrable name; an owner-listed loopback
 * stand-in's, that of the built-in it stands in for; null for anyone else.
 */
function partyOf(id: string, policyPublishers: readonly ListedPublisher[]): string | null {
  if (isBuiltinPublisher(id)) return registrableName(id);
  const listed = policyPublishers.find((p) => p.id === id);
  const stood = listed === undefined ? null : standsInFor(listed);
  return stood === null ? null : registrableName(stood);
}

/**
 * True when publishers `id` and `other` are one party, so either may carry the other's id in its
 * texts: built-ins of one registrable name (Make.fun's site and its dev site share their headers,
 * as `make.fun entry v1`), or an owner-listed loopback site standing in for one of them. Any
 * other owner-listed or pinned publisher never is.
 */
export function sameParty(
  id: string,
  other: string,
  policyPublishers: readonly ListedPublisher[] = [],
): boolean {
  const party = partyOf(id, policyPublishers);
  return party !== null && party === partyOf(other, policyPublishers);
}

function asPublisher(p: ListedPublisher): RailsPublisher {
  const stood = standsInFor(p);
  return {
    id: p.id,
    origin: p.origin,
    keys: [...(p.keys ?? [])],
    ...(stood === null ? {} : { stands_in_for: stood }),
  };
}

/**
 * The publisher that speaks for `origin`: a built-in one first (an owner's entry cannot loosen what
 * agentpay ships), then one the owner lists. Null when no one is known for it, so a first pin from
 * it is held for the owner.
 */
export function publisherFor(
  origin: string,
  policyPublishers: readonly ListedPublisher[] = [],
): RailsPublisher | null {
  const wanted = railsOriginOf(origin);
  if (wanted === null) return null;
  const builtin = BUILTIN_PUBLISHERS.find((p) => p.origin === wanted);
  if (builtin !== undefined) return asPublisher(builtin);
  const listed = policyPublishers.find((p) => railsOriginOf(p.origin) === wanted);
  return listed === undefined ? null : asPublisher(listed);
}

/**
 * The publisher of the rails `id` (a local file names its publisher this way): built-in first, then
 * the owner's list. Null when no one publishes that id.
 */
export function publisherById(
  id: string,
  policyPublishers: readonly ListedPublisher[] = [],
): RailsPublisher | null {
  const builtin = BUILTIN_PUBLISHERS.find((p) => p.id === id);
  if (builtin !== undefined) return asPublisher(builtin);
  const listed = policyPublishers.find((p) => p.id === id);
  return listed === undefined ? null : asPublisher(listed);
}

/**
 * The pinned rails an origin selects: those whose `origins` list it (after {@link railsOriginOf};
 * a value that is no rails origin selects none). The store's rule that no two pinned ids on one
 * cluster share an origin keeps this to one file per cluster; pass the rails of one chain.
 */
export function railsForOrigin<R extends { payload: Pick<RailsPayload, 'origins'> }>(
  origin: string,
  rails: readonly R[],
): R[] {
  const wanted = railsOriginOf(origin);
  if (wanted === null) return [];
  return rails.filter((r) => r.payload.origins.includes(wanted));
}
