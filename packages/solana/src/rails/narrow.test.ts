import { readFileSync } from 'node:fs';
import { type Address, generateKeyPairSigner } from '@solana/kit';
import { describe, expect, it } from 'vitest';
import { encodeRailsPayload, openRails, sealRails, serializeRailsEnvelope } from './envelope.ts';
import {
  CONTROL_EFFECTS,
  isControlText,
  isRotation,
  narrows,
  railsUpdate,
  railsWidenings,
  ruleTightens,
  type SignedRailsPayload,
} from './narrow.ts';
import { prefixRule, type RailsPayload, type RailsText } from './schema.ts';

const old = openRails(
  readFileSync(new URL('./fixtures/makefun.example.json', import.meta.url), 'utf8'),
);

/** The example at the next version, changed by `edit`, signed by the same key. */
function next(edit: (p: RailsPayload) => void = () => {}): SignedRailsPayload {
  const payload = structuredClone(old.payload);
  payload.version = old.payload.version + 1;
  edit(payload);
  return { payload, signers: [...old.signers] };
}

function text(p: RailsPayload, id: string): RailsText {
  const found = p.texts.find((t) => t.id === id);
  if (found === undefined) throw new Error(`no text ${id}`);
  return found;
}

const STRANGER = 'ExampLeStrangerFeePayer111111111111111111111' as Address;

describe('narrows', () => {
  it('accepts the same file at a higher version, and refuses it at the same version', () => {
    expect(narrows(old, next())).toBe(true);
    expect(narrows(old, { ...next(), payload: { ...next().payload, version: 1 } })).toBe(false);
  });

  it('accepts a dropped fee payer and refuses an added one', () => {
    expect(
      narrows(
        old,
        next((p) => p.fee_payers.pop()),
      ),
    ).toBe(true);
    expect(
      railsWidenings(
        old,
        next((p) => p.fee_payers.push(STRANGER)),
      ),
    ).toEqual(['fee_payers widened']);
  });

  it('refuses a new program instruction and accepts a dropped one', () => {
    // An instruction the example does not list (it lists the deposit and withdrawal already).
    const added = next((p) =>
      p.programs.prize_escrow?.instructions.push({
        name: 'cancel_escrow',
        discriminator: '0102030405060708',
      }),
    );
    expect(railsWidenings(old, added)).toEqual([
      'programs.prize_escrow.cancel_escrow added or changed',
    ]);
    // The same name under another discriminator is a change, not the listed instruction.
    const changed = next((p) => {
      const deposit = p.programs.prize_escrow?.instructions.find(
        (i) => i.name === 'submit_proposal',
      );
      if (deposit !== undefined) deposit.discriminator = '0807060504030201';
    });
    expect(railsWidenings(old, changed)).toEqual([
      'programs.prize_escrow.submit_proposal added or changed',
    ]);
    expect(
      narrows(
        old,
        next((p) => p.programs.side_market?.instructions.pop()),
      ),
    ).toBe(true);
    expect(
      narrows(
        old,
        next((p) => delete p.programs.side_market),
      ),
    ).toBe(true);
  });

  it('refuses a program moved to another id, and an account added or moved', () => {
    expect(
      narrows(
        old,
        next((p) => {
          if (p.programs.side_market) p.programs.side_market.id = STRANGER;
        }),
      ),
    ).toBe(false);
    expect(
      narrows(
        old,
        next((p) => Object.assign(p.accounts, { creator: STRANGER })),
      ),
    ).toBe(false);
    expect(
      narrows(
        old,
        next((p) => Object.assign(p.accounts, { fund: STRANGER })),
      ),
    ).toBe(false);
    expect(
      narrows(
        old,
        next((p) => delete p.accounts.fund),
      ),
    ).toBe(true);
  });

  it('refuses a new mint, origin, cosigner or memo prefix', () => {
    expect(
      narrows(
        old,
        next((p) => p.mints.push(STRANGER)),
      ),
    ).toBe(false);
    expect(
      narrows(
        old,
        next((p) => p.origins.push('https://evil.example')),
      ),
    ).toBe(false);
    expect(
      narrows(
        old,
        next((p) => p.cosigners.push(STRANGER)),
      ),
    ).toBe(false);
    expect(
      narrows(
        old,
        next((p) => p.memo_prefixes.push('')),
      ),
    ).toBe(false);
    expect(
      narrows(
        old,
        next((p) => p.memo_prefixes.pop()),
      ),
    ).toBe(true);
  });

  it('refuses another signer, added or instead', async () => {
    const other = await generateKeyPairSigner();
    const bumped = next().payload;
    const signedByOther = openRails(
      serializeRailsEnvelope(await sealRails(encodeRailsPayload(bumped), [other])),
    );
    expect(railsWidenings(old, signedByOther)).toEqual(['signers differ']);
    expect(narrows(old, { payload: bumped, signers: [...old.signers, other.address] })).toBe(false);
  });

  it('tells a key rotation from a narrowing and from a widening', async () => {
    const pinned = old.signers[0] as Address;
    const fresh = (await generateKeyPairSigner()).address;
    expect(railsUpdate(old, next())).toEqual({ kind: 'narrowing' });

    // A pinned key co-signs with a new one, or the new set drops the old key: a rotation.
    const added = { ...next(), signers: [pinned, fresh] };
    expect(railsUpdate(old, added)).toEqual({ kind: 'rotation', added: [fresh], removed: [] });
    expect(isRotation(old, added)).toBe(true);
    const handover = { payload: added.payload, signers: [fresh] };
    const bumped = next((p) => Object.assign(p, { version: p.version + 1 }));
    const after = { ...bumped, signers: [fresh] };
    expect(railsUpdate(added, after)).toEqual({ kind: 'rotation', added: [], removed: [pinned] });

    // A rotation that also narrows is still a rotation.
    expect(isRotation(old, { ...next((p) => p.fee_payers.pop()), signers: [pinned, fresh] })).toBe(
      true,
    );

    // Signed by no pinned key: a widening, whatever else it keeps.
    expect(railsUpdate(old, handover)).toEqual({
      kind: 'widening',
      widenings: ['signers differ', 'signed by no key pinned now'],
      held: ['signers differ', 'signed by no key pinned now'],
    });

    // A new key and anything else widened: a widening naming both, every line held.
    const widened = { ...next((p) => p.fee_payers.push(STRANGER)), signers: [pinned, fresh] };
    expect(isRotation(old, widened)).toBe(false);
    expect(railsUpdate(old, widened)).toEqual({
      kind: 'widening',
      widenings: ['signers differ', 'fee_payers widened'],
      held: ['signers differ (with another change in the same version)', 'fee_payers widened'],
    });

    // The same keys at the same version are no rotation, nor is another id.
    expect(isRotation(old, { payload: old.payload, signers: [pinned, fresh] })).toBe(false);
    const renamed = next((p) => Object.assign(p, { id: 'other' }));
    expect(isRotation(old, { ...renamed, signers: [pinned, fresh] })).toBe(false);

    // Same signers, something widened: a widening without the signer line.
    expect(
      railsUpdate(
        old,
        next((p) => p.mints.push(STRANGER)),
      ),
    ).toEqual({
      kind: 'widening',
      widenings: ['mints widened'],
      held: [`mints widened (${STRANGER} is not the chain's USDC)`],
    });
  });

  it('refuses another cluster or id', () => {
    expect(
      narrows(
        old,
        next((p) => Object.assign(p, { cluster: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1' })),
      ),
    ).toBe(false);
    expect(
      narrows(
        old,
        next((p) => Object.assign(p, { id: 'other' })),
      ),
    ).toBe(false);
  });

  it('lets texts drop or tighten, never widen', () => {
    expect(
      narrows(
        old,
        next((p) => p.texts.splice(2, 1)),
      ),
    ).toBe(true);
    expect(
      narrows(
        old,
        next((p) => p.texts.push({ ...text(p, 'wallet'), id: 'wallet-v2' })),
      ),
    ).toBe(false);

    const tighten: ((t: RailsPayload) => void)[] = [
      (p) => Object.assign(text(p, 'entry-v1').fields, { 'Issued At': 'fresh_s:300' }),
      (p) => Object.assign(text(p, 'entry-v1').fields, { Competition: 'one_of:paid-bounty' }),
      (p) => Object.assign(text(p, 'revocation').fields, { Then: 'one_of:hold' }),
      (p) => Object.assign(text(p, 'entry-v1'), { max_bytes: 1024 }),
      (p) =>
        Object.assign(text(p, 'siws'), { statements: text(p, 'siws').statements?.slice(0, 1) }),
      (p) => Object.assign(text(p, 'entry-v3'), { optional: ['Repo', 'Source'] }),
      (p) => {
        const t = text(p, 'entry-v1');
        delete t.fields.Repo;
        t.optional = ['Source'];
      },
    ];
    for (const edit of tighten) expect(railsWidenings(old, next(edit))).toEqual([]);

    const widen: ((t: RailsPayload) => void)[] = [
      (p) => Object.assign(text(p, 'entry-v1').fields, { 'Issued At': 'fresh_s:900' }),
      (p) => Object.assign(text(p, 'entry-v1').fields, { Wallet: 'any' }),
      (p) => Object.assign(text(p, 'entry-v1').fields, { Wallet: 'not_self' }),
      (p) => Object.assign(text(p, 'revocation').fields, { Then: 'one_of:hold|release|keep' }),
      (p) => Object.assign(text(p, 'entry-v1').fields, { Extra: 'self' }),
      (p) => delete text(p, 'entry-v1').fields.Nonce,
      (p) => Object.assign(text(p, 'entry-v1'), { optional: ['Repo', 'Source', 'Wallet'] }),
      (p) => Object.assign(text(p, 'entry-v1'), { max_bytes: 4096 }),
      (p) => Object.assign(text(p, 'entry-v1'), { effect: 'sign_in' }),
      (p) => Object.assign(text(p, 'entry-v1'), { first_line: 'make.fun entry v9' }),
      (p) => Object.assign(text(p, 'siws'), { statements: ['Anything. No transaction, no fee.'] }),
    ];
    for (const edit of widen) expect(railsWidenings(old, next(edit)).length).toBe(1);
    // A statement list where there was none only tightens.
    expect(
      narrows(
        old,
        next((p) =>
          Object.assign(text(p, 'merge'), { statements: ['Merge. No transaction, no fee.'] }),
        ),
      ),
    ).toBe(true);
  });

  it('compares by_prefix rules value by value', () => {
    const pin = "pin this account's rewards to the wallet ";
    const was = { by_prefix: [prefixRule(pin, 'payout_after_prefix')] };
    expect(ruleTightens(was, { by_prefix: [prefixRule(pin, 'hold')] })).toBe(true);
    expect(ruleTightens(was, { by_prefix: [prefixRule(pin, 'allow')] })).toBe(false);
    expect(ruleTightens(was, { by_prefix: [prefixRule('change the username ', 'allow')] })).toBe(
      false,
    );
    expect(
      ruleTightens(was, { by_prefix: [prefixRule(`${pin}Exam`, 'payout_after_prefix')] }),
    ).toBe(true);
    expect(
      ruleTightens(was, {
        by_prefix: [prefixRule(`${pin}Exam`, 'hold'), prefixRule(pin, 'payout_after_prefix')],
      }),
    ).toBe(true);
    // First match decides: a listed narrower prefix after a wider one never answers.
    expect(
      ruleTightens(
        { by_prefix: [prefixRule(pin, 'hold'), prefixRule(`${pin}Exam`, 'allow')] },
        { by_prefix: [prefixRule(`${pin}Exam`, 'allow')] },
      ),
    ).toBe(false);
    expect(ruleTightens('any', was)).toBe(true);
    expect(ruleTightens(was, 'any')).toBe(false);
    expect(ruleTightens('self', was)).toBe(false);
    expect(ruleTightens('max_ttl_s:600', 'fresh_s:300')).toBe(false);
    expect(ruleTightens('origin_host', 'origin_host')).toBe(true);
  });
});

describe('railsUpdate: what applies by itself and what is held', () => {
  const USDC = old.payload.mints[0] as Address;
  const weigh = (edit: (p: RailsPayload) => void) =>
    railsUpdate(old, next(edit), { usdcMint: USDC });
  const held = (edit: (p: RailsPayload) => void): string[] => {
    const update = weigh(edit);
    if (update.kind !== 'widening') throw new Error(`expected a widening, got ${update.kind}`);
    return update.held;
  };

  it('takes the control effects from the contract: a merge, a revocation, an account change', () => {
    expect([...CONTROL_EFFECTS].sort()).toEqual(['account_change', 'merge', 'revocation']);
    expect(isControlText(text(old.payload, 'merge'))).toBe(true);
    expect(isControlText(text(old.payload, 'account-change'))).toBe(true);
    // A text pointing a payout is a control one whatever its effect.
    expect(isControlText(text(old.payload, 'entry-v2'))).toBe(true);
    expect(isControlText(text(old.payload, 'delegation'))).toBe(true);
    expect(isControlText(text(old.payload, 'entry-v1'))).toBe(false);
    expect(isControlText(text(old.payload, 'siws'))).toBe(false);
  });

  it('applies a new text with a first line of its own, a new program, instruction or account, and new keys', () => {
    const bounded: ((p: RailsPayload) => void)[] = [
      (p) =>
        p.texts.push({ ...text(p, 'entry-v1'), id: 'entry-v4', first_line: 'make.fun entry v4' }),
      (p) =>
        p.programs.prize_escrow?.instructions.push({
          name: 'cancel_escrow',
          discriminator: '0102030405060708',
        }),
      (p) => {
        p.programs.launchpad = {
          id: STRANGER,
          instructions: [{ name: 'buy', discriminator: '0807060504030201' }],
        };
      },
      (p) => Object.assign(p.accounts, { creator: STRANGER }),
      (p) => p.fee_payers.push(STRANGER),
      (p) => p.cosigners.push(STRANGER),
      (p) => p.memo_prefixes.push('make.fun launch '),
      (p) => p.origins.push('https://www.make.fun'),
      // A text that is no control one may widen its bytes, statements and fields.
      (p) => Object.assign(text(p, 'entry-v1'), { max_bytes: 4096 }),
      (p) =>
        Object.assign(text(p, 'entry-v1').fields, { 'Issued At': 'fresh_s:900', Extra: 'any' }),
      (p) => Object.assign(text(p, 'siws'), { statements: ['Anything. No transaction, no fee.'] }),
    ];
    for (const edit of bounded) {
      const update = weigh(edit);
      expect(update.kind).toBe('widening');
      expect(update.kind === 'widening' ? update.held : null).toEqual([]);
    }
    // The chain's USDC, added where it was not listed, applies too; nothing else does.
    const without: SignedRailsPayload = {
      ...old,
      payload: { ...structuredClone(old.payload), mints: [] },
    };
    const withUsdc: SignedRailsPayload = {
      ...without,
      payload: { ...without.payload, version: 2, mints: [USDC] },
    };
    expect(railsUpdate(without, withUsdc, { usdcMint: USDC })).toMatchObject({ held: [] });
    expect(railsUpdate(without, withUsdc)).toMatchObject({
      held: [`mints widened (${USDC} is not the chain's USDC)`],
    });
  });

  it('holds a relabel, a changed first line, any widening of a control text, a look-alike new text and another mint', () => {
    expect(held((p) => Object.assign(text(p, 'merge'), { effect: 'sign_in' }))).toEqual([
      'texts.merge: effect changed (merge is a control text)',
    ]);
    expect(held((p) => Object.assign(text(p, 'entry-v1'), { effect: 'sign_in' }))).toEqual([
      'texts.entry-v1: effect changed (a pinned text keeps its first line and effect)',
    ]);
    expect(
      held((p) => Object.assign(text(p, 'entry-v1'), { first_line: 'make.fun entry v9' })),
    ).toEqual([
      'texts.entry-v1: first_line changed (a pinned text keeps its first line and effect)',
    ]);
    expect(
      held((p) =>
        Object.assign(text(p, 'revocation').fields, { Then: 'one_of:hold|release|keep' }),
      ),
    ).toEqual(['texts.revocation: field Then rule widened (revocation is a control text)']);
    expect(held((p) => Object.assign(text(p, 'entry-v2'), { max_bytes: 8192 }))).toEqual([
      'texts.entry-v2: max_bytes rose (entry-v2 is a control text)',
    ]);
    // A control text's first line moved, and a new text taking the old one: both held.
    const merge = text(old.payload, 'merge');
    expect(
      held((p) => {
        Object.assign(text(p, 'merge'), {
          first_line: '{host} wants you to fuse your Solana account:',
        });
        p.texts.push({ ...merge, id: 'sign-in-2', effect: 'sign_in' });
      }),
    ).toEqual([
      'texts.merge: first_line changed (merge is a control text)',
      "texts.sign-in-2 added (its first line equals the pinned text merge's)",
    ]);
    expect(
      held((p) =>
        p.texts.push({
          ...text(p, 'entry-v1'),
          id: 'entry-v1x',
          first_line: 'make.fun entry v1 extra',
        }),
      ),
    ).toEqual(["texts.entry-v1x added (its first line starts with the pinned text entry-v1's)"]);
    expect(
      held((p) =>
        p.texts.push({ ...text(p, 'entry-v1'), id: 'entry', first_line: 'make.fun entry' }),
      ),
    ).toEqual(["texts.entry added (its first line is the start of the pinned text entry-v1's)"]);
    // A templated shadow of a control text, the pinned one dropped so the file itself holds no
    // pair: {host} is read as each origin, so it is the same first line.
    const shadow = (shadowed: string, first_line: string) =>
      held((p) => {
        const was = text(p, shadowed);
        p.texts.splice(p.texts.indexOf(was), 1);
        p.texts.push({ ...text(p, 'siws'), id: 'shadow', effect: 'sign_in', first_line });
      });
    expect(shadow('account-change', '{host} account change v1')).toEqual([
      "texts.shadow added (its first line equals the pinned text account-change's)",
    ]);
    expect(
      shadow('merge', "make.fun wants you to merge your Solana account's make.fun account:"),
    ).toEqual(["texts.shadow added (its first line equals the pinned text merge's)"]);
    // A templated text of its own applies.
    expect(
      held((p) =>
        p.texts.push({
          ...text(p, 'siws'),
          id: 'link',
          first_line: '{host} wants you to link your Solana account:',
        }),
      ),
    ).toEqual([]);
    expect(held((p) => p.mints.push(STRANGER))).toEqual([
      `mints widened (${STRANGER} is not the chain's USDC)`,
    ]);
    // Only the held lines are named held; what is bounded beside them is a widening still.
    const both = weigh((p) => {
      p.fee_payers.push(STRANGER);
      p.mints.push(STRANGER);
    });
    expect(both).toEqual({
      kind: 'widening',
      widenings: ['fee_payers widened', 'mints widened'],
      held: [`mints widened (${STRANGER} is not the chain's USDC)`],
    });
  });

  it('applies a rotation alone, holds it with anything else, and with shipped keys trusts only those', async () => {
    const pinned = old.signers[0] as Address;
    const fresh = (await generateKeyPairSigner()).address;
    expect(railsUpdate(old, { ...next(), signers: [pinned, fresh] }).kind).toBe('rotation');
    const withText = {
      ...next((p) =>
        p.texts.push({ ...text(p, 'entry-v1'), id: 'entry-v4', first_line: 'make.fun entry v4' }),
      ),
      signers: [pinned, fresh],
    };
    expect(railsUpdate(old, withText, { usdcMint: USDC })).toEqual({
      kind: 'widening',
      widenings: ['signers differ', 'texts.entry-v4 added'],
      held: ['signers differ (with another change in the same version)', 'texts.entry-v4 added'],
    });
    // With shipped keys, a file signed by a shipped key alone rotates to it; one signed by the
    // pinned key alone, when that key is not shipped, speaks for no one.
    expect(railsUpdate(old, { ...next(), signers: [fresh] }, { trusted: [fresh] })).toEqual({
      kind: 'rotation',
      added: [fresh],
      removed: [pinned],
    });
    expect(
      railsUpdate(
        old,
        next((p) => p.fee_payers.push(STRANGER)),
        { trusted: [fresh] },
      ),
    ).toMatchObject({
      kind: 'widening',
      widenings: ['fee_payers widened', 'signed by no key pinned now'],
    });
  });
});
