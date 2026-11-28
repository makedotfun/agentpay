import { describe, expect, it } from 'vitest';
import {
  BUILTIN_PUBLISHERS,
  isBuiltinPublisher,
  isLoopbackRailsOrigin,
  type ListedPublisher,
  MAKE_FUN_RAILS_KEY,
  publisherById,
  publisherFor,
  railsForOrigin,
  railsIdOf,
  railsOriginOf,
  sameParty,
  standsInFor,
} from './publishers.ts';
import type { RailsPayload } from './schema.ts';

const KEY = 'ExampLeMakefunRai1sSigner11111111111111111';
/** Make.fun's rails signing key, as Make.fun publishes it. */
const SHIPPED_KEY = '4aWJJTN9MGWE8Hbjw9SFC46EoM1aZbM7Aptt8TyvQpnq';

const LISTED: readonly ListedPublisher[] = [
  { id: 'acme.example', origin: 'https://acme.example', keys: [KEY] },
  { id: '127.0.0.1', origin: 'http://127.0.0.1:4321' },
  // An owner's entry for a built-in origin does not replace the built-in.
  { id: 'make.fun', origin: 'https://make.fun', keys: [KEY] },
];

function pinned(
  id: string,
  origins: string[],
): { payload: Pick<RailsPayload, 'origins'>; id: string } {
  return { id, payload: { origins } };
}

describe('publishers', () => {
  it("ships make.fun and its dev site with Make.fun's rails key, so no first fetch sets their keys", () => {
    // Pinned as written, so a changed key is a change a reviewer sees here.
    expect(MAKE_FUN_RAILS_KEY).toBe(SHIPPED_KEY);
    expect(BUILTIN_PUBLISHERS).toEqual([
      { id: 'make.fun', origin: 'https://make.fun', keys: [SHIPPED_KEY] },
      { id: 'dev.make.fun', origin: 'https://dev.make.fun', keys: [SHIPPED_KEY] },
    ]);
    expect(publisherFor('https://dev.make.fun')).toEqual(BUILTIN_PUBLISHERS[1]);
    expect(publisherById('dev.make.fun')).toEqual(BUILTIN_PUBLISHERS[1]);
    for (const p of BUILTIN_PUBLISHERS) expect(railsIdOf(p.origin)).toBe(p.id);
  });

  it('answers the built-in publisher of an origin first, then one the owner lists', () => {
    expect(publisherFor('https://make.fun')).toEqual(BUILTIN_PUBLISHERS[0]);
    // The owner's entry for make.fun lends it no key: the shipped one alone speaks for it.
    expect(publisherFor('https://make.fun/', LISTED)).toEqual({
      id: 'make.fun',
      origin: 'https://make.fun',
      keys: [SHIPPED_KEY],
    });
    expect(publisherFor('https://acme.example', LISTED)).toEqual({
      id: 'acme.example',
      origin: 'https://acme.example',
      keys: [KEY],
    });
    expect(publisherFor('http://127.0.0.1:4321', LISTED)).toEqual({
      id: '127.0.0.1',
      origin: 'http://127.0.0.1:4321',
      keys: [],
    });
    expect(publisherFor('https://acme.example')).toBeNull();
    expect(publisherFor('https://evil.example', LISTED)).toBeNull();
    // Another port, scheme or a path is another origin, or none.
    expect(publisherFor('https://make.fun:8443', LISTED)).toBeNull();
    expect(publisherFor('http://make.fun', LISTED)).toBeNull();
    expect(publisherFor('https://make.fun/login', LISTED)).toBeNull();
  });

  it('answers the publisher of a rails id, built-in first', () => {
    expect(publisherById('make.fun', LISTED)).toEqual(BUILTIN_PUBLISHERS[0]);
    expect(publisherById('acme.example', LISTED)?.keys).toEqual([KEY]);
    expect(publisherById('acme.example')).toBeNull();
    expect(publisherById('evil', LISTED)).toBeNull();
  });

  it('reads an origin as URL.origin writes it, and nothing else', () => {
    expect(railsOriginOf('https://make.fun')).toBe('https://make.fun');
    expect(railsOriginOf('https://Make.FUN/')).toBe('https://make.fun');
    expect(railsOriginOf('https://make.fun:443')).toBe('https://make.fun');
    expect(railsOriginOf('http://localhost:3000/')).toBe('http://localhost:3000');
    for (const bad of [
      'http://make.fun',
      'https://make.fun/x',
      'https://make.fun/?a=1',
      'https://a@make.fun',
      'make.fun',
      'ftp://make.fun',
      '',
    ]) {
      expect(railsOriginOf(bad), bad).toBeNull();
    }
    expect(railsIdOf('https://make.fun')).toBe('make.fun');
    expect(railsIdOf('http://127.0.0.1:4321')).toBe('127.0.0.1');
  });

  it('selects the pinned rails whose origins list an origin', () => {
    const rails = [
      pinned('make.fun', ['https://make.fun', 'https://www.make.fun']),
      pinned('acme.example', ['https://acme.example']),
    ];
    expect(railsForOrigin('https://make.fun', rails).map((r) => r.id)).toEqual(['make.fun']);
    expect(railsForOrigin('https://www.make.fun/', rails).map((r) => r.id)).toEqual(['make.fun']);
    expect(railsForOrigin('https://acme.example', rails).map((r) => r.id)).toEqual([
      'acme.example',
    ]);
    expect(railsForOrigin('https://evil.example', rails)).toEqual([]);
    expect(railsForOrigin('not an origin', rails)).toEqual([]);
    expect(railsForOrigin('https://make.fun', [])).toEqual([]);
  });
});

describe('a loopback site standing in for a built-in publisher', () => {
  const LOCAL = '127.0.0.1';
  const LOCAL_ORIGIN = 'http://127.0.0.1:43600';
  const standIn: ListedPublisher = { id: LOCAL, origin: LOCAL_ORIGIN, stands_in_for: 'make.fun' };

  it('takes stands_in_for only on a loopback origin, naming a built-in, under its own hostname', () => {
    expect(isBuiltinPublisher('make.fun')).toBe(true);
    expect(isBuiltinPublisher('dev.make.fun')).toBe(true);
    expect(isBuiltinPublisher('shop.make.fun')).toBe(false);
    for (const loopback of ['http://127.0.0.1:1', 'http://[::1]:8080', 'http://localhost']) {
      expect(isLoopbackRailsOrigin(loopback), loopback).toBe(true);
    }
    for (const remote of ['https://localhost', 'https://make.fun', 'http://make.fun', 'x']) {
      expect(isLoopbackRailsOrigin(remote), remote).toBe(false);
    }
    expect(standsInFor(standIn)).toBe('make.fun');
    expect(
      standsInFor({
        id: 'localhost',
        origin: 'http://localhost:3000',
        stands_in_for: 'dev.make.fun',
      }),
    ).toBe('dev.make.fun');
    // A remote origin, a make.fun subdomain, a non-built-in id or another host's id: none.
    expect(
      standsInFor({ ...standIn, id: 'pub.example', origin: 'https://pub.example' }),
    ).toBeNull();
    expect(
      standsInFor({ ...standIn, id: 'shop.make.fun', origin: 'https://shop.make.fun' }),
    ).toBeNull();
    expect(standsInFor({ ...standIn, stands_in_for: 'pub.example' })).toBeNull();
    expect(standsInFor({ ...standIn, id: 'localhost' })).toBeNull();
    expect(standsInFor({ id: LOCAL, origin: LOCAL_ORIGIN })).toBeNull();
  });

  it('counts the stand-in as the party of the built-in it names, and no one else', () => {
    // Without a stand-in: the two built-ins of one registrable name are one party.
    expect(sameParty('make.fun', 'dev.make.fun')).toBe(true);
    expect(sameParty(LOCAL, 'make.fun')).toBe(false);
    expect(sameParty(LOCAL, 'make.fun', [{ id: LOCAL, origin: LOCAL_ORIGIN }])).toBe(false);
    expect(sameParty(LOCAL, 'make.fun', [standIn])).toBe(true);
    expect(sameParty('make.fun', LOCAL, [standIn])).toBe(true);
    expect(sameParty(LOCAL, 'dev.make.fun', [standIn])).toBe(true);
    // A listed remote site is never a party of a built-in, whatever its entry says.
    const remote: ListedPublisher = {
      id: 'pub.example',
      origin: 'https://pub.example',
      stands_in_for: 'make.fun',
    };
    expect(sameParty('pub.example', 'make.fun', [standIn, remote])).toBe(false);
    expect(sameParty('pub.example', LOCAL, [standIn, remote])).toBe(false);
  });

  it('shows stands_in_for on the publisher it answers, and only for a stand-in', () => {
    expect(publisherFor(LOCAL_ORIGIN, [standIn])).toEqual({
      id: LOCAL,
      origin: LOCAL_ORIGIN,
      keys: [],
      stands_in_for: 'make.fun',
    });
    expect(publisherById(LOCAL, [standIn])?.stands_in_for).toBe('make.fun');
    expect(
      publisherFor('https://pub.example', [
        { ...standIn, id: 'pub.example', origin: 'https://pub.example' },
      ]),
    ).toEqual({
      id: 'pub.example',
      origin: 'https://pub.example',
      keys: [],
    });
    // It never replaces the built-in it names: make.fun's own origin answers make.fun.
    expect(publisherFor('https://make.fun', [standIn])).toEqual(BUILTIN_PUBLISHERS[0]);
  });
});
