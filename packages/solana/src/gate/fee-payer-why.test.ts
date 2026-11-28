import { beforeAll, describe, expect, it } from 'vitest';
import { classifyInstructions, decodeWire } from '../decode.ts';
import {
  entryFeeHousePaid,
  MAKEFUN_ORIGIN,
  type MakefunWorld,
  makefunPolicy,
  makefunWorld,
  type TestRails,
  testRails,
} from '../fixtures-makefun.ts';
import { pinnedProgramsOf } from '../instructions.ts';
import { judgeFeePayer } from './rules.ts';
import type { PinnedRails } from './types.ts';

/**
 * `fee_payer_not_pinned` names the right reason: when rails ARE pinned for the asserted origin but
 * do not list the fee payer, it says so (the publisher's file is what would list it); "nothing is
 * pinned" is kept for an origin nothing is pinned for. Found by Make.fun's fee proof through the
 * built bin, where `rails list` showed the site pinned while the refusal said nothing was.
 */

let world: MakefunWorld;
let withoutHouse: TestRails;

beforeAll(async () => {
  world = await makefunWorld();
  // Make.fun's rails, its house fee payer left out of fee_payers.
  withoutHouse = await testRails(world.keys, (p) => ({
    ...p,
    fee_payers: p.fee_payers.filter((key) => key !== world.keys.houseFeePayer.address),
  }));
});

async function why(rails: readonly PinnedRails[]): Promise<string> {
  const fee = entryFeeHousePaid(world);
  const verdict = await judgeFeePayer({
    decoded: classifyInstructions(decodeWire(fee.wire, 'base64'), pinnedProgramsOf(rails)),
    wallet: world.keys.wallet.address,
    chain: withoutHouse.payload.cluster,
    rails,
    policy: makefunPolicy(),
    origin: MAKEFUN_ORIGIN,
  });
  if (!('rule' in verdict)) throw new Error(`a rail was named: ${JSON.stringify(verdict.rail)}`);
  expect(verdict.rule).toBe('fee_payer_not_pinned');
  expect(verdict.why).not.toMatch(/agentpay rails|`|\{/);
  return verdict.why;
}

describe('fee_payer_not_pinned says why', () => {
  it('rails pinned for the origin that do not list the fee payer: the publisher’s file would, the step first', async () => {
    const house = world.keys.houseFeePayer.address;
    const text = await why([withoutHouse.pinned]);
    expect(text).not.toContain('nothing is pinned');
    expect(text.startsWith("the publisher's rails file for https://make.fun")).toBe(true);
    expect(text).toContain(`would have to list the fee payer ${house}`);
    expect(text).toContain('the rails pinned for https://make.fun (make.fun) do not list it');
    expect(text).toContain("the wallet owner's to change");
  });

  it('nothing pinned for the origin: says nothing is pinned, and how one is', async () => {
    const text = await why([]);
    expect(text).toContain('nothing is pinned for https://make.fun on this chain');
    expect(text).toContain('rails.publishers');
  });
});
