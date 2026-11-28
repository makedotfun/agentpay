import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { WalletError } from './api.ts';
import { SpendWindow } from './window.ts';

/**
 * A spend ledger a newer wallet wrote, met by this one: an older binary beside a newer one on the
 * same home must not be a way to get budget back. A member this reader does not know, at the top,
 * on a spend, on an entry or in a lapse, or a format above its own, refuses every use of the
 * ledger, and the file is never rewritten. Every ledger is a temp file.
 */

const ONE_USDC = 1_000_000n;
/** Unix milliseconds on a whole second. */
const T0 = 1_800_000_000_000;
const SIG_A =
  '5VERv8NMvzbJMEkV8xnrLkEaWRtSz9CosKDYjCJjBRnbJLgp8uirBgmQpjKhoR4tjF3ZpRzrFmBV6UjKdiSZkQUW';
const LAPSE = {
  chain: 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp',
  signer: '9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin',
  blockhash: 'GHtXQBsoZHVnNFa9YevAzFr17DJjgHXk3ycTKD5xD3Zi',
  slot: 500n,
  signedHeight: 850n,
};

let dir: string;
let file: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'agentpay-window-newer-'));
  file = join(dir, 'wallets', 'mcp-spend.json');
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function windowOn(path: string): SpendWindow {
  return new SpendWindow({
    perCall: ONE_USDC,
    perDay: ONE_USDC,
    selfFeeLamportsPerDay: 100_000n,
    unlistedPerDay: ONE_USDC,
    solPerDayLamports: 100_000n,
    mintCaps: { MintA: { perCall: 10n, perDay: 10n } },
    file: path,
    now: () => T0,
  });
}

type Ledger = Record<string, unknown> & { spends: Record<string, unknown>[] };

/** A ledger this release wrote: every list it keeps holds an entry, one spend has its lapse. */
function written(): Ledger {
  const window = windowOn(file);
  window.reserveTransaction('sol_a', {
    amount: 300_000n,
    lamports: 5_000n,
    unlisted: true,
    solLamports: 2_000n,
    tokens: [{ mint: 'MintA', amount: 3n }],
    lapse: LAPSE,
  });
  window.selfPaid('sol_a', { signature: SIG_A, lastValidBlockHeight: 900n });
  window.finalizedHeightSeen(LAPSE.chain, 800n);
  return JSON.parse(readFileSync(file, 'utf8')) as Ledger;
}

/** The ledger rewritten with `edit` applied, as a newer wallet would have written it. */
function newer(edit: (ledger: Ledger) => void): string {
  const ledger = written();
  edit(ledger);
  const text = `${JSON.stringify(ledger)}\n`;
  writeFileSync(file, text, { mode: 0o600 });
  return text;
}

/** The thrown error of `act`, which must throw. */
function thrownBy(act: () => unknown): unknown {
  try {
    act();
  } catch (error) {
    return error;
  }
  throw new Error('it did not throw');
}

const first = (list: unknown): Record<string, unknown> => {
  const [entry] = list as Record<string, unknown>[];
  if (entry === undefined) throw new Error('an empty list');
  return entry;
};

describe('a ledger a newer wallet wrote', () => {
  it('is read as it is when it holds only what this wallet writes', () => {
    written();
    const window = windowOn(file);
    expect(window.left()).toBe(700_000n);
    expect(window.lamportsLeft()).toBe(95_000n);
    expect(window.unlistedLeft()).toBe(700_000n);
    expect(window.solLeft()).toBe(98_000n);
    expect(window.mintLeft('MintA')).toBe(7n);
    expect(window.reserve('next', 100_000n)).toBe(true);
  });

  it.each([
    [
      'a member at its top',
      (l: Ledger) => Object.assign(l, { caps: [{ amount: '1' }] }),
      'at its top',
    ],
    [
      'a member on a spend',
      (l: Ledger) => Object.assign(first(l.spends), { hold: true }),
      'on a spend',
    ],
    [
      "a member in a spend's lapse",
      (l: Ledger) => Object.assign(first(l.spends).lapse as object, { epoch: '7' }),
      "in a spend's lapse",
    ],
    [
      'a member on an entry of lamports',
      (l: Ledger) => Object.assign(first(l.lamports), { priority: '9' }),
      'on an entry of lamports',
    ],
    [
      'a member on an entry of tokens',
      (l: Ledger) => Object.assign(first(l.tokens), { decimals: 6 }),
      'on an entry of tokens',
    ],
    ['a format above this one', (l: Ledger) => Object.assign(l, { v: 2 }), 'format 2'],
  ])('holding %s refuses a spend, says to update, and is never rewritten', (_name, edit, where) => {
    const before = newer(edit);
    const window = windowOn(file);
    const refused = thrownBy(() => window.reserve('next', 1n));
    expect(refused).toBeInstanceOf(WalletError);
    expect(refused).toMatchObject({ code: 'LEDGER_UNREADABLE' });
    const message = (refused as Error).message;
    expect(message).toContain(`budget ledger ${file}`);
    expect(message).toContain('a newer agentpay wrote it');
    expect(message).toContain(where);
    expect(message).toContain('until this agentpay is updated');
    expect(message).toContain('nothing is paid against it');

    // Every write refuses before it writes; every read refuses too.
    for (const act of [
      () => window.reserveTransaction('next', { amount: 1n, lamports: 1n }),
      () => window.record('next', 1n),
      () => window.release('sol_a'),
      () => window.selfPaid('sol_a', { signature: SIG_A, lastValidBlockHeight: 901n }),
      () => window.landed('sol_a'),
      () => window.finalizedHeightSeen(LAPSE.chain, 801n),
      () => window.left(),
      () => window.check(1n),
      () => window.sponsoredLapsing(5),
    ]) {
      expect(thrownBy(act)).toMatchObject({ code: 'LEDGER_UNREADABLE' });
    }
    expect(readFileSync(file, 'utf8')).toBe(before);
    expect(existsSync(`${file}.lock`)).toBe(false);
  });

  it('names the member it does not know', () => {
    newer((l) => Object.assign(first(l.spends), { reservedFor: 'later' }));
    const refused = thrownBy(() => windowOn(file).reserve('next', 1n)) as Error;
    expect(refused.message).toContain('"reservedFor" on a spend, which this one does not know');
  });
});
