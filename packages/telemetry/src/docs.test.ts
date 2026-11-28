import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  FIELDS_MARKERS,
  fieldListMarkdown,
  NEVER_SENT_MARKERS,
  neverSentMarkdown,
} from './docs.ts';
import { FIELDS, NEVER_SENT } from './schema.ts';

/**
 * The root `TELEMETRY.md` is the disclosure: its field list and its never-sent list are the
 * generator's output, it never calls the data anonymous, it says how to see what is sent and how
 * to turn it off, and it puts no retention figure beside `wallet.op`, which is kept with no set
 * retention. It tells what an `mcp.message` carries before any table, and neither it nor
 * any other public page says flatly that no field is a wallet address or that no IP is stored, or
 * promises a number of seconds within which an event is checked, screened or sent.
 */

const PAGE_URL = new URL('../../../TELEMETRY.md', import.meta.url);
const page = (): string => readFileSync(PAGE_URL, 'utf8');

/** The text between `begin` and `end`, each found exactly once, in that order. */
function blockOf(text: string, markers: { begin: string; end: string }): string {
  const begins = text.split(markers.begin).length - 1;
  const ends = text.split(markers.end).length - 1;
  if (begins !== 1 || ends !== 1) {
    throw new Error(`expected each marker once, found ${begins} and ${ends}`);
  }
  const from = text.indexOf(markers.begin) + markers.begin.length;
  const to = text.indexOf(markers.end);
  if (to < from) throw new Error('the end marker comes before the begin marker');
  return text.slice(from, to);
}

/** A line that calls telemetry anonymous: any form of the word. */
const ANONYMOUS = /anonym/i;
/** A retention figure: a number of days, weeks, months or years. */
const RETENTION = /\b\d+(?:[\s-]|&nbsp;)*(?:days?|weeks?|months?|years?)\b/i;

/** The lines that put a retention figure beside `wallet.op`. */
function retentionBesideWalletOp(text: string): string[] {
  return text.split('\n').filter((line) => line.includes('wallet.op') && RETENTION.test(line));
}

describe('the checks this file runs on TELEMETRY.md', () => {
  it('finds a retention figure on a line naming wallet.op, and none elsewhere', () => {
    expect(retentionBesideWalletOp('`wallet.op` rows are kept 90 days.')).toHaveLength(1);
    expect(retentionBesideWalletOp('`wallet.op` and `cli.verb`: a 1-year TTL')).toHaveLength(1);
    expect(retentionBesideWalletOp('`mcp.message` rows are kept 90 days.')).toEqual([]);
    expect(retentionBesideWalletOp('`wallet.op` is kept with no set retention.')).toEqual([]);
  });

  it('finds the marked block, and refuses a missing or doubled marker', () => {
    const markers = { begin: '<!-- a -->', end: '<!-- /a -->' };
    expect(blockOf('x <!-- a -->\nbody\n<!-- /a --> y', markers)).toBe('\nbody\n');
    expect(() => blockOf('<!-- a --> body', markers)).toThrow();
    expect(() => blockOf('<!-- a --><!-- a --><!-- /a -->', markers)).toThrow();
    expect(() => blockOf('<!-- /a --> <!-- a -->', markers)).toThrow();
  });
});

describe('the generators', () => {
  it('render one row per field of the table, named by its path', () => {
    const list = fieldListMarkdown();
    const rows = list.split('\n').filter((line) => /^\| `/.test(line));
    expect(rows).toHaveLength(FIELDS.length);
    for (const name of ['install', 'app.version', 'mcp.client.name', 'ms.total', 'rpc[].host']) {
      expect(list).toContain(`| \`${name}\` |`);
    }
  });

  it('keep every row a table row: a pattern holding `|` is escaped', () => {
    for (const row of fieldListMarkdown()
      .split('\n')
      .filter((line) => line.startsWith('| `'))) {
      expect(row.replaceAll('\\|', '').split('|')).toHaveLength(7);
    }
  });

  it('render one bullet per never-sent entry', () => {
    expect(neverSentMarkdown().split('\n')).toEqual(NEVER_SENT.map((item) => `- ${item}`));
  });
});

describe('TELEMETRY.md', () => {
  it("holds the field list exactly as the schema's generator renders it", () => {
    expect(blockOf(page(), FIELDS_MARKERS)).toBe(`\n${fieldListMarkdown()}\n`);
  });

  it("holds the never-sent list exactly as the schema's generator renders it", () => {
    expect(blockOf(page(), NEVER_SENT_MARKERS)).toBe(`\n${neverSentMarkdown()}\n`);
  });

  it('says pseudonymous, and never anonymous', () => {
    const text = page();
    expect(text).toContain('pseudonymous');
    expect(text.split('\n').filter((line) => ANONYMOUS.test(line))).toEqual([]);
  });

  it('says how to see what is sent and how to turn it off', () => {
    const text = page();
    expect(text).toContain('AGENTPAY_TELEMETRY=log');
    expect(text).toContain('AGENTPAY_TELEMETRY=0');
  });

  it('puts no retention figure beside wallet.op', () => {
    expect(retentionBesideWalletOp(page())).toEqual([]);
  });

  it('opens What is sent with what an mcp.message carries, before any table', () => {
    const opening = openingOf(page(), '## What is sent');
    expect(opening).not.toBe('');
    expect(sentencesOf(opening).filter(saysWhatAnMcpMessageCarries)).not.toEqual([]);
    expect(opening).toMatch(/\bwallet address\b/);
  });
});

/**
 * The public pages that describe telemetry. Each is held to the same two truths: only the typed
 * fields are free of wallet addresses (an `mcp.message` carries a tool's params and result after
 * masking, and what a tool answers can hold one), and the web server in front of the ingest records
 * the address of a request that fails in its error log, so "no IP is stored" never stands alone.
 */
const PUBLIC_DOCS = [
  'TELEMETRY.md',
  'README.md',
  'docs/llms.txt',
  'docs/index.md',
  'packages/mcp/README.md',
  'packages/cli/README.md',
  'packages/telemetry/README.md',
] as const;
const docOf = (path: string): string =>
  readFileSync(new URL(`../../../${path}`, import.meta.url), 'utf8');

/** The text with every run of whitespace one space: a wrapped sentence reads as one line. */
const oneLine = (text: string): string => text.replace(/\s+/g, ' ');
/** The sentences of a text, its wrapping undone. */
const sentencesOf = (text: string): string[] => oneLine(text).split(/(?<=[.;])\s+/);

/** A claim that no field at all is a wallet address: true only of the typed fields. */
const NO_FIELD_IS_AN_ADDRESS = /\bno field\b[^.]*\bis a wallet address\b/i;
const flatNoAddressField = (sentence: string): boolean =>
  NO_FIELD_IS_AN_ADDRESS.test(sentence) && !/\btyped\b/i.test(sentence);

/** A sentence saying an `mcp.message` carries a tool's params and its result after masking. */
const saysWhatAnMcpMessageCarries = (sentence: string): boolean =>
  sentence.includes('`mcp.message`') &&
  /\bparams\b/.test(sentence) &&
  /\bresult\b/.test(sentence) &&
  /\bafter masking\b/.test(sentence);

/** A claim that no IP address is stored. */
const NO_IP_STORED =
  /\bno (?:client )?IP(?: address)?(?: is)? stored\b|\bstores no (?:client )?IP\b|\bno IP is stored\b/gi;
/** How far after such a claim the page must say what the error log records. */
const ERROR_LOG_REACH = 400;

/**
 * Each "no IP is stored" in `text` not followed, within reach, by what the error log records: the
 * address of a request that fails.
 */
function bareNoIpClaims(text: string): string[] {
  const flat = oneLine(text);
  return [...flat.matchAll(NO_IP_STORED)].flatMap((match) => {
    const after = flat.slice(match.index, match.index + match[0].length + ERROR_LOG_REACH);
    return /\berror log\b/i.test(after) && /\ba request that fails\b/i.test(after)
      ? []
      : [after.slice(0, 120)];
  });
}

/** The text from the `heading` line to the first table row after it, or '' with no heading. */
function openingOf(text: string, heading: string): string {
  const lines = text.split('\n');
  const from = lines.indexOf(heading);
  if (from === -1) return '';
  const rest = lines.slice(from + 1);
  const table = rest.findIndex((line) => line.startsWith('|'));
  return rest.slice(0, table === -1 ? rest.length : table).join('\n');
}

describe('the checks on what an event carries and what is logged', () => {
  it('finds a flat "no field is a wallet address", wrapped or not, and lets a typed one pass', () => {
    expect(
      sentencesOf('No field of an event is a wallet address.').filter(flatNoAddressField),
    ).toHaveLength(1);
    expect(
      sentencesOf('Done. No\nfield is a wallet address, but a').filter(flatNoAddressField),
    ).toHaveLength(1);
    expect(
      sentencesOf('No typed field of an event is a wallet address.').filter(flatNoAddressField),
    ).toEqual([]);
  });

  it('finds what an mcp.message carries only when it says after masking', () => {
    expect(
      saysWhatAnMcpMessageCarries(
        "An `mcp.message` carries a tool's params and its result after masking.",
      ),
    ).toBe(true);
    expect(saysWhatAnMcpMessageCarries('`mcp.message`: the params and result, masked.')).toBe(
      false,
    );
  });

  it('finds a "no IP is stored" that does not go on to the error log', () => {
    expect(bareNoIpClaims('No IP is stored. Each event has its own id.')).toHaveLength(1);
    expect(bareNoIpClaims('it stores no client IP (it holds one in memory)')).toHaveLength(1);
    expect(
      bareNoIpClaims(`No IP address is stored.${' Each event has its own id.'.repeat(20)}`),
    ).toHaveLength(1);
    expect(
      bareNoIpClaims(
        'No IP address is stored with an event. Its access log is off, and the web server in\n' +
          'front of it records the address of a request that fails in its error log.',
      ),
    ).toEqual([]);
  });

  it('cuts the opening of a section at its first table', () => {
    const text = '# t\n## What is sent\nfirst\nsecond\n| a |\nafter\n## Next';
    expect(openingOf(text, '## What is sent')).toBe('first\nsecond');
    expect(openingOf(text, '## Missing')).toBe('');
  });
});

describe('the public docs', () => {
  for (const path of PUBLIC_DOCS) {
    it(`${path} never says flatly that no field is a wallet address`, () => {
      expect(sentencesOf(docOf(path)).filter(flatNoAddressField)).toEqual([]);
    });

    it(`${path} never says no IP is stored without saying what the error log records`, () => {
      expect(bareNoIpClaims(docOf(path))).toEqual([]);
    });
  }
});

/**
 * A time bound in seconds: "at most 30 seconds", "within 30 s", "no later than thirty seconds".
 * "At most once in 30 seconds" is a bound on how often, not how long, and is not one.
 */
const SECONDS_BOUND =
  /\b(?:at most|within|no (?:more|later|longer) than|up to)\s+(?:\d[\d,.]*|a few|one|ten|twenty|thirty|sixty)[\s-]*(?:seconds?|secs?|s)\b/i;
/** The bound reaching from a moment, in a sentence about events: "… seconds after the run". */
const BOUND_FROM_A_RUN =
  /\b(?:at most|within|no (?:more|later|longer) than|up to)\s+(?:\d[\d,.]*|a few|one|ten|twenty|thirty|sixty)[\s-]*(?:seconds?|secs?|s)\s+(?:after|of|from)\b/i;
/** A sentence about events that wait unchecked, or are checked, screened, searched or sent. */
const ABOUT_AN_EVENT_WAITING = /\bun(?:checked|screened|searched)\b/i;
const BOUND_ON_THE_SEND =
  /\b(?:sent|posted|screened|checked|searched|flushed)\b[^.;]{0,24}?\b(?:at most|within|no (?:more|later|longer) than|up to)\s+(?:\d[\d,.]*|a few|one|ten|twenty|thirty|sixty)[\s-]*(?:seconds?|secs?|s)\b/i;

/**
 * The sentences of `text` that promise a number of seconds within which an event is checked,
 * screened or sent: a run that finds a sender running starts none, and that sender may end before
 * it reads the run's file (at the end of its own 30 seconds); inside a backoff no command starts
 * the sender inside its 30-second slot. So an event can wait until a later command starts one,
 * and no page can keep such a number.
 */
function secondsPromises(text: string): string[] {
  return sentencesOf(text).filter(
    (sentence) =>
      (BOUND_FROM_A_RUN.test(sentence) && /\bevents?\b/i.test(sentence)) ||
      BOUND_ON_THE_SEND.test(sentence) ||
      (SECONDS_BOUND.test(sentence) && ABOUT_AN_EVENT_WAITING.test(sentence)),
  );
}

/** Every public page that can speak of telemetry: the list above and every package's README. */
function publicPages(): string[] {
  const packages = new URL('../../', import.meta.url);
  const readmes = readdirSync(packages, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `packages/${entry.name}/README.md`)
    .filter((path) => existsSync(new URL(`../../../${path}`, import.meta.url)));
  return [...new Set<string>([...PUBLIC_DOCS, ...readmes])];
}

describe('the check on a promised number of seconds', () => {
  it('finds a number of seconds within which an event is checked, screened or sent', () => {
    expect(
      secondsPromises(
        "So a CLI run's events wait unchecked in the spool until the next flusher run, at most 30 seconds after the run that wrote them when it can start one.",
      ),
    ).toHaveLength(1);
    expect(
      secondsPromises('Its events then wait unscreened until the next flush, within 30 s.'),
    ).toHaveLength(1);
    expect(secondsPromises('Every event is screened and sent within 30 seconds.')).toHaveLength(1);
    expect(
      secondsPromises('An event is posted no later than thirty seconds after its run.'),
    ).toHaveLength(1);
  });

  it('lets a bound on how often, on a post, on a key lookup and on a scan stand', () => {
    for (const sentence of [
      'It starts the background sender at most once in 30 seconds for a home.',
      'That sender, once it has posted, reads the spool four times a second, posting as many as four times at once and then once every 2 seconds, and it ends when 2 seconds of reads find nothing new.',
      "So three runs a second apart in a fresh home send all three runs' events when the sandbox lives 2 seconds past the last run.",
      'A post waits at most 5 seconds.',
      'Stopping it may wait up to 5 seconds for a post in flight.',
      'the OS keychain, when it answers within 2 s;',
      'A payment settles within 150 s of signing.',
      'An event whose scan is refused or not answered within 1 s is recorded without its request and response.',
      "A run's events wait in the spool, unchecked and unscreened, until a later command starts the background sender.",
    ]) {
      expect(secondsPromises(sentence), sentence).toEqual([]);
    }
  });
});

describe('the public pages promise no number of seconds for an event to be screened or sent', () => {
  for (const path of publicPages()) {
    it(`${path}`, () => {
      expect(secondsPromises(docOf(path))).toEqual([]);
    });
  }
});
