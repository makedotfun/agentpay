import {
  ADDRESS_LINE,
  HOST_PLACEHOLDER,
  type RailsPayload,
  type RailsText,
  STATEMENT_LINE,
} from '../rails/schema.ts';

/**
 * Reading a text against a rails `texts[]` entry: which entry its first line names,
 * and its fields laid out as the entry's shape says. Nothing here judges a value; `./judge.ts`
 * applies the rules.
 */

/** Between a segment and the next in a `segments` text. */
export const SEGMENT_SEPARATOR = '; ';

/** Between a field's name and its value. */
const NAME_SEPARATOR = ': ';

/**
 * Characters a text may not hold: C0 controls but LF, DEL, C1 controls, the Unicode line and
 * paragraph separators, the bidirectional embeddings, overrides and isolates, and the byte order
 * mark. Each can make what a person reads differ from what is signed.
 */
function isHidden(code: number): boolean {
  return (
    (code <= 0x1f && code !== 0x0a) ||
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029 ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

/** The first hidden character of `text`, as `U+XXXX`, or null. */
export function hiddenCharacter(text: string): string | null {
  for (const ch of text) {
    const code = ch.codePointAt(0) ?? 0;
    if (isHidden(code)) return `U+${code.toString(16).toUpperCase().padStart(4, '0')}`;
  }
  return null;
}

/** A field line's name, as the rails schema spells field names. */
const FIELD_NAME = /^[A-Z][A-Za-z0-9]*( [A-Za-z0-9]+)*$/;

/** ASCII letters lowered, every other character kept (hosts compare ASCII case-insensitively). */
export function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** The host (`host[:port]`, lowercase) of a rails origin. */
export function hostOf(origin: string): string {
  return new URL(origin).host;
}

/**
 * The line a text's entry is picked by: for a `lines` entry the text up to its first LF, for a
 * `segments` entry that line up to its first `; `.
 */
export function leadOf(text: string, shape: RailsText['shape']): string {
  const lf = text.indexOf('\n');
  const line = lf < 0 ? text : text.slice(0, lf);
  if (shape === 'lines') return line;
  const sep = line.indexOf(SEGMENT_SEPARATOR);
  return sep < 0 ? line : line.slice(0, sep);
}

/**
 * Whether `lead` is the entry's `first_line`: its literal parts byte for byte, each
 * {@link HOST_PLACEHOLDER} the host of one of the payload's origins (the same one for every
 * placeholder, ASCII case-insensitive). The answer is the origin the placeholder stood for, the
 * empty string for a first line with no placeholder, or null when `lead` is not it.
 */
export function matchFirstLine(
  entry: RailsText,
  origins: RailsPayload['origins'],
  lead: string,
): string | null {
  const parts = entry.first_line.split(HOST_PLACEHOLDER);
  if (parts.length === 1) return lead === entry.first_line ? '' : null;
  for (const origin of origins) {
    const host = hostOf(origin);
    if (matchesWithHost(parts, host, lead)) return origin;
  }
  return null;
}

function matchesWithHost(parts: readonly string[], host: string, lead: string): boolean {
  let at = 0;
  for (let i = 0; i < parts.length; i++) {
    const literal = parts[i] ?? '';
    if (!lead.startsWith(literal, at)) return false;
    at += literal.length;
    if (i === parts.length - 1) break;
    if (asciiLower(lead.slice(at, at + host.length)) !== host) return false;
    at += host.length;
  }
  return at === lead.length;
}

/** A text laid out by its entry: each field's value by name, pseudo-fields included. */
export type ParsedText =
  | { ok: true; values: ReadonlyMap<string, string> }
  | { ok: false; why: string };

function fail(why: string): ParsedText {
  return { ok: false, why };
}

/**
 * Lay `text` (no trailing newline, its lead already matched to `entry`) out as `entry.shape`
 * says. A refusal names the first thing out of place: a hidden character, a line or segment that
 * is not `<Name>: <value>`, a field the entry does not list or one given twice, a missing
 * pseudo-field line, a statement the entry does not list. A field the entry lists and the text
 * lacks is reported by name too, unless `optional` names it.
 */
export function parseText(text: string, entry: RailsText): ParsedText {
  const hidden = hiddenCharacter(text);
  if (hidden !== null) return fail(`the text holds the hidden character ${hidden}`);
  const values = new Map<string, string>();
  const optional = new Set(entry.optional ?? []);
  let rest: readonly string[];
  if (entry.shape === 'lines') {
    const lines = text.split('\n');
    let i = 1;
    const wantsAddress = ADDRESS_LINE in entry.fields;
    const wantsStatement = STATEMENT_LINE in entry.fields;
    if (wantsAddress) {
      const line = lines[i];
      const present = line !== undefined && line !== '' && !isFieldLine(line);
      if (present) {
        values.set(ADDRESS_LINE, line);
        i += 1;
      } else if (!optional.has(ADDRESS_LINE)) {
        return fail('the line under the first line is not the address');
      }
    }
    if (wantsStatement) {
      const present = lines[i] === '';
      if (present) {
        const statement = lines[i + 1];
        if (statement === undefined || statement === '' || lines[i + 2] !== '') {
          return fail('the statement is not one line set off by a blank line before and after it');
        }
        values.set(STATEMENT_LINE, statement);
        i += 3;
      } else if (!optional.has(STATEMENT_LINE)) {
        return fail('the text has no statement set off by blank lines');
      }
    }
    rest = lines.slice(i);
  } else {
    if (text.includes('\n')) return fail('a segments text is one line, and this one has several');
    rest = text.split(SEGMENT_SEPARATOR).slice(1);
  }
  const what = entry.shape === 'lines' ? 'line' : 'segment';
  for (const item of rest) {
    const sep = item.indexOf(NAME_SEPARATOR);
    const name = sep < 0 ? '' : item.slice(0, sep);
    if (sep < 0 || !FIELD_NAME.test(name)) {
      return fail(`the ${what} "${clip(item)}" is not of the form "<Name>: <value>"`);
    }
    // FIELD_NAME never matches a pseudo-field's name, so neither can be given as a field line.
    if (!Object.hasOwn(entry.fields, name)) {
      return fail(`the text carries the field ${name}, which its entry does not list`);
    }
    if (values.has(name)) return fail(`the text carries the field ${name} twice`);
    values.set(name, item.slice(sep + NAME_SEPARATOR.length));
  }
  for (const name of Object.keys(entry.fields)) {
    if (!values.has(name) && !optional.has(name)) return fail(`the text lacks the field ${name}`);
  }
  if (entry.statements !== undefined) {
    const statement = values.get(STATEMENT_LINE);
    if (statement !== undefined && !entry.statements.includes(statement)) {
      return fail('the statement is not one its entry lists');
    }
  }
  return { ok: true, values };
}

function isFieldLine(line: string): boolean {
  const sep = line.indexOf(NAME_SEPARATOR);
  return sep > 0 && FIELD_NAME.test(line.slice(0, sep));
}

/** A value shown in a reason, cut to keep the reason one short sentence. */
export function clip(s: string, max = 48): string {
  return s.length <= max ? s : `${s.slice(0, max - 1)}…`;
}
