import {
  type MakefunKeys,
  type MakefunTexts,
  type MakefunTextsFor,
  makefunTexts,
  type TestRails,
  testRails,
} from '@agentpay/solana/fixtures-makefun';
import {
  BUILTIN_PUBLISHERS,
  RAILS_WELL_KNOWN_PATH,
  type RailsPayload,
  type RailsPublisher,
} from '@agentpay/solana/rails';
import type { PolicyPublisher } from '../policy.ts';

/**
 * Make.fun's rails for tests, whatever keys agentpay ships for Make.fun. agentpay ships the
 * publishers https://make.fun and https://dev.make.fun, and once it ships their rails key a first
 * pin from them takes only a file that key signed, which no test holds. So a test that needs
 * Make.fun's rails pinned either pins them from a local Make.fun server the owner lists as standing
 * in for `make.fun` (an owner-listed loopback site: the keys its first file names are the ones the
 * wallet learns, and its texts may still spell `make.fun`, as that publisher's party), or, where
 * the real origin is its subject, hands its rails store the built-in list with a key the test made
 * ({@link shippedWith}).
 */

/** The stand-in's rails `id`: its origin's hostname. */
export const STAND_IN_ID = '127.0.0.1';
/** The stand-in's origin. Nothing listens on it: each test's fetch stub answers for it. */
export const STAND_IN_ORIGIN = 'http://127.0.0.1:43611';
/** The host Make.fun's texts name when the stand-in serves them (`makefunTexts`' `domain`). */
export const STAND_IN_HOST: string = new URL(STAND_IN_ORIGIN).host;
/** Where the stand-in serves its rails file. */
export const STAND_IN_WELL_KNOWN: string = `${STAND_IN_ORIGIN}${RAILS_WELL_KNOWN_PATH}`;

/** The `rails.publishers` entry listing the stand-in, as the owner writes it in `policy.json`. */
export const STAND_IN_PUBLISHER: Readonly<PolicyPublisher> = {
  id: STAND_IN_ID,
  origin: STAND_IN_ORIGIN,
  stands_in_for: 'make.fun',
};

/** A `policy.json` body: `v: 1`, then `fields`, its `rails.publishers` listing the stand-in. */
export function standInPolicy(fields: Record<string, unknown> = {}): Record<string, unknown> {
  const rails = (fields.rails ?? {}) as { publishers?: unknown[] };
  return {
    v: 1,
    ...fields,
    rails: { ...rails, publishers: [...(rails.publishers ?? []), STAND_IN_PUBLISHER] },
  };
}

/**
 * Make.fun's test rails as the stand-in serves them: its own id and origin, Make.fun's keys,
 * programs and texts, signed by `keys.railsSigner`. `change` edits the payload first, as
 * `testRails` takes it.
 */
export function standInRails(
  keys: MakefunKeys,
  change?: (payload: RailsPayload) => RailsPayload,
): Promise<TestRails> {
  return testRails(keys, (p) => ({
    ...(change === undefined ? p : change(p)),
    id: STAND_IN_ID,
    origins: [STAND_IN_ORIGIN],
  }));
}

/**
 * Make.fun's texts as the stand-in serves them: its own host where make.fun's would be, and its own
 * `http:` origin in every URI (the fixtures write `https://<domain>`), so each names the origin a
 * caller passes as `--origin`. The `make.fun` headers stay, as a local Make.fun server writes them.
 */
export function standInTexts(w: Omit<MakefunTextsFor, 'domain'>): MakefunTexts {
  const texts = makefunTexts({ ...w, domain: STAND_IN_HOST });
  return JSON.parse(
    JSON.stringify(texts).replaceAll(`https://${STAND_IN_HOST}`, STAND_IN_ORIGIN),
  ) as MakefunTexts;
}

/**
 * agentpay's built-in publishers as a release shipping `keys` for each carries them, for a
 * `RailsStore`'s `builtins`: a test pinning from https://make.fun itself then holds the key that
 * speaks for it.
 */
export function shippedWith(...keys: string[]): RailsPublisher[] {
  return BUILTIN_PUBLISHERS.map((p) => ({ id: p.id, origin: p.origin, keys }));
}
