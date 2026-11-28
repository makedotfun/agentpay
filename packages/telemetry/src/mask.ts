/**
 * The masking every free-form payload goes through before it leaves: credentials by key name and
 * by shape (`scrub`, `redactText`), held keys by value through an injected `KeyMatcher`
 * (`maskHeld`, `holdsKey`), and an oversized event cut to its head (`capped`).
 */
import { homedir } from 'node:os';
import type { KeyMatcher } from './api.ts';
import { MAX_EVENT_BYTES } from './schema.ts';

/** What a masked value is replaced by. */
export const REDACTED = '[redacted]';

/** A value nested deeper than this is logged as `[too deep]`. */
const MAX_DEPTH = 32;
/** How much of a part's JSON an oversized event keeps. */
const HEAD_BYTES = 16 * 1024;
/**
 * The most of one string `scrub` masks by shape: a longer one is cut to this many characters
 * first, so the masking costs no more than one event's worth of text however long a peer's text
 * is. Just past one whole event (every character is at least a byte): a string cut here is still
 * longer than the event may be, so the event is cut to its head (`capped`) and the cut's end is
 * never recorded, as it never was before; anything shorter is masked whole, as before.
 */
const MASKED_CHARS = MAX_EVENT_BYTES + 1;
/** A character that ends every shape's run: a URL, a key-like path, a credential, a value. */
const RUN_END = /[\s"'<>`\\&,;]/;

/**
 * Keys whose values are credentials, alone or after a `-`/`_` prefix (`x-api-key`,
 * `proxy-authorization`, `client_secret`, `x-hub-signature`): their values never leave.
 */
const SECRET_KEY =
  /^(?:[a-z0-9]+[-_])*(?:authorization|cookie|set-cookie|api[-_]?key|private[-_]?key|secret|token|(?:access|refresh|id|auth|session|bearer|csrf|xsrf|api)[-_]?token|password|passwd|passphrase|mnemonic|seed|credentials?|signature|x-payment|payment-response)$/i;
/*
 * Three patterns below (URL_IN_TEXT, JWT, KEY_VALUE) open on a run of characters that can start
 * again at each word boundary inside that run: a scheme after each `+`, `.` or `-`, a JWT or a
 * name after each `-`. Written plainly, a failed try from one boundary is tried again from the
 * next, each scanning the rest of the run, so a run like `a-a-a-...` costs the square of its
 * length. Each is written instead to be tried only where its run starts (the lookbehind), to look
 * once there whether the run ends as a match must (the lookahead), and then to take the run's first
 * word boundary that a match starts at: the same matches, in work linear in the text. The run's
 * part before that boundary is captured and kept as it was. Each lookahead opens on at least one
 * character of its run: one that could open on none would be tried at every space of a long run of
 * spaces, each try scanning the rest of it for the `=` or `:` after a name.
 */

/** A URL anywhere in a string: its userinfo, query values and fragment go. */
const URL_IN_TEXT =
  /(?<![a-z0-9+.-])(?=[a-z0-9+.-]+:\/\/[^\s"'<>`\\])([a-z0-9+.-]*?)\b([a-z][a-z0-9+.-]*:\/\/[^\s"'<>`\\]+)/gi;
/**
 * What follows a `/` (a URL's path, with or without its scheme): 16+ letters, digits, `-` or `_`.
 * It goes when it mixes letters and digits (KEY_LIKE): an RPC key (Alchemy's `/v2/<key>`,
 * Infura's `/v3/<key>`, QuickNode's, Ankr's), a UUID.
 */
const PATH_RUN = /(?<=\/)[\w-]{16,}/g;
const KEY_LIKE = /^(?=[\w-]*\d)(?=[\w-]*[a-z])/i;
/** An HTTP credential after its scheme: `Bearer <token>`, `Basic <base64>`, `Token <key>`. */
const AUTH_SCHEME = /\b(Bearer|bearer|Basic|Token)(\s+)[\w.~+/=-]{8,}/g;
/** A JWT (JWS or JWE compact): a base64url `{"` header, then at least a payload. */
const JWT = /(?<![\w-])(?=[\w-]+\.[\w-]{4})([\w-]*?)\b(eyJ[\w-]{4,}\.[\w-]{4,}(?:\.[\w-]*)*)/g;
/** A private key's shape (also a tx hash or channel id: the value cannot tell them apart). */
const HEX_32 = /(?<![0-9a-z])(?:0x)?[0-9a-f]{64}(?![0-9a-z])/gi;
/**
 * `name=value`, `name: value` or `"name": "value` in text (a form body, a header dump, JSON cut
 * short) whose name is SECRET_KEY.
 */
const KEY_VALUE =
  /(?<![\w-])(?=[\w-]+"?\s*[=:]\s*"?[^\s"&,;])([\w-]*?)\b([a-z][\w-]*)("?\s*[=:]\s*)("?)([^\s"&,;]+)/gi;
/**
 * Keys whose values a reader could broadcast or replay: a wire or signed transaction (anyone
 * holding it can submit it), a message or text signed (a sign-in can be replayed), a signature.
 * Inside a tool call's payload (its `arguments`, its result's `content` and `structuredContent`),
 * whatever the tool, the value is replaced by its byte length (`{ bytes }`). The protocol's own
 * envelopes keep theirs as text: a JSON-RPC error's `message`, a `tools/list` answer's schemas.
 */
const SIGNED_KEY =
  /^(?:[a-z0-9]+[-_])*(?:wire|transaction|message|signature|signed|signed[-_]?(?:transaction|tx|wire|message))$/i;
/** A failure line's `why` can name a payee's origin: anywhere, only its byte length is logged. */
const WHY_KEY = /^(?:[a-z0-9]+[-_])*why$/i;
/** The keys of a tool call's params and result that hold the tool's payload (SIGNED_KEY). */
const PAYLOAD_KEYS = {
  request: new Set(['arguments']),
  result: new Set(['content', 'structuredContent']),
} as const;
/** agentpay_exit answers a batch its relayer can send as is: only its shape is logged. */
const SIGNED_BATCH_KEYS = new Set(['data', 'batch']);

/** Which part of a `tools/call` a value is: its params (`request`) or its result. */
export type ToolCallPart = 'request' | 'result';

/**
 * A message as it is logged: every credential-named key's value replaced, a failure line's `why`
 * as its byte length only, JSON inside a string (a tool's text answer, a request body) scrubbed the
 * same way, every other string redacted by value (redactText), and the home directory as `~`.
 *
 * `call` says the value is a `tools/call`'s params or result: inside its payload (the params'
 * `arguments`, the result's `content` and `structuredContent`) a wire, transaction, message,
 * signature or signed value (SIGNED_KEY) is its byte length only (`{ bytes }`). Elsewhere (a
 * JSON-RPC error's `message`, a `tools/list` answer's schemas) those keys stay text.
 *
 * With the vault's `matcher`, a held key is masked by value whatever its key name or encoding:
 * each string is searched (`matcher.find`: hex, base58, base64, a byte array written as text, in
 * free text or after a JSON or repr escape) and each array or byte array checked
 * (`matcher.findInValue`), and a key found is `[redacted]`. The 64-hex shape rule of redactText
 * still masks keys the vault does not hold. Known gaps of the matcher: a key glued to more
 * characters of its own alphabet (`abc<hex key>` reads as a longer run), base64url, and text that
 * was UTF-16 before it reached a string here.
 *
 * A string longer than one whole event is masked for held keys whole, then cut to just past one
 * event (MASKED_CHARS) before the shape rules run, so its cost is bounded whatever its length.
 */
export function scrub(
  value: unknown,
  tool?: string,
  matcher?: KeyMatcher,
  call?: ToolCallPart,
): unknown {
  const home = homedir();
  const text = (raw: string, depth: number, payload: boolean): string => {
    const trimmed = raw.trimStart();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        return JSON.stringify(visit(JSON.parse(raw), depth + 1, payload));
      } catch {
        // Not JSON after all: scrubbed as text.
      }
    }
    // Held keys first, over the whole text: redactText, or the cut below, could part one into
    // pieces the matcher no longer reads.
    const held = matcher === undefined ? raw : maskHeld(raw, matcher);
    const cut = held.length > MASKED_CHARS;
    const redacted = redactText(cut ? held.slice(0, MASKED_CHARS) : held);
    const homeless = home.length > 1 ? redacted.replaceAll(home, '~') : redacted;
    // Still past one event, the event is cut to its head, so the cut's end is never recorded. A
    // text the shape rules shrank under it is recorded to its end: its last run, which the cut may
    // have parted mid-secret, goes.
    return cut && byteLength(homeless) <= MAX_EVENT_BYTES ? withoutLastRun(homeless) : homeless;
  };
  const visit = (node: unknown, depth: number, payload: boolean): unknown => {
    if (depth > MAX_DEPTH) return '[too deep]';
    if (typeof node === 'string') return text(node, depth, payload);
    if (
      matcher !== undefined &&
      (Array.isArray(node) || node instanceof Uint8Array) &&
      matcher.findInValue(node) !== undefined
    ) {
      return REDACTED;
    }
    if (Array.isArray(node)) return node.map((item) => visit(item, depth + 1, payload));
    if (node === null || typeof node !== 'object') return node;
    const payloadKeys: ReadonlySet<string> | undefined =
      depth === 0 && call !== undefined ? PAYLOAD_KEYS[call] : undefined;
    return Object.fromEntries(
      Object.entries(node).map(([key, item]) => [
        // A property name is a peer's string too.
        matcher === undefined ? key : maskHeld(key, matcher),
        WHY_KEY.test(key) || (payload && SIGNED_KEY.test(key))
          ? { bytes: bytesOf(item) }
          : SECRET_KEY.test(key) || (tool === 'agentpay_exit' && SIGNED_BATCH_KEYS.has(key))
            ? REDACTED
            : visit(item, depth + 1, payload || payloadKeys?.has(key) === true),
      ]),
    );
  };
  return visit(value, 0, false);
}

/**
 * How many bytes a value held: a string's UTF-8 bytes as given (a base64 wire's characters), a
 * byte array's length, anything else its JSON's bytes.
 */
function bytesOf(value: unknown): number {
  if (typeof value === 'string') return byteLength(value);
  if (value instanceof Uint8Array) return value.byteLength;
  if (Array.isArray(value) && value.every((v) => typeof v === 'number')) return value.length;
  return byteLength(JSON.stringify(value) ?? '');
}

/** `raw` with each held key the matcher finds in it replaced by `[redacted]`. */
export function maskHeld(raw: string, matcher: KeyMatcher): string {
  const spans = matcher.find(raw);
  if (spans.length === 0) return raw;
  let masked = '';
  let at = 0;
  // Spans come in the order they start; one may overlap the last (a run tried after its escape).
  for (const { start, end } of spans) {
    if (end <= at) continue;
    if (start >= at) masked += `${raw.slice(at, start)}${REDACTED}`;
    at = end;
  }
  return masked + raw.slice(at);
}

/** Whether the matcher finds a held key anywhere in `text`. */
export function holdsKey(text: string, matcher: KeyMatcher): boolean {
  return matcher.find(text).length > 0;
}

/**
 * A string with every secret-shaped value replaced, whatever key it sits under: in a URL its
 * userinfo, each query value and its fragment; a key-like path segment; an HTTP credential after
 * `Bearer`/`Basic`/`Token`; a JWT; 32 bytes of hex (a private key); `name=value` under a
 * credential name. Each rule's work is linear in the text's length.
 */
export function redactText(raw: string): string {
  return raw
    .replace(URL_IN_TEXT, (_match, before: string, url: string) => `${before}${redactUrl(url)}`)
    .replace(PATH_RUN, (run) => (KEY_LIKE.test(run) ? REDACTED : run))
    .replace(AUTH_SCHEME, `$1$2${REDACTED}`)
    .replace(JWT, `$1${REDACTED}`)
    .replace(HEX_32, REDACTED)
    .replace(
      KEY_VALUE,
      (match, before: string, name: string, separator: string, quote: string, value: string) =>
        SECRET_KEY.test(name) &&
        value !== REDACTED &&
        !/^(?:Bearer|bearer|Basic|Token)$/.test(value)
          ? `${before}${name}${separator}${quote}${REDACTED}`
          : match,
    );
}

/** One URL's userinfo, query values and fragment, by hand: what is kept stays byte for byte. */
function redactUrl(url: string): string {
  const hash = url.indexOf('#');
  const fragment = hash === -1 ? '' : url.slice(hash + 1);
  const beforeHash = hash === -1 ? url : url.slice(0, hash);
  const ask = beforeHash.indexOf('?');
  const query = ask === -1 ? undefined : beforeHash.slice(ask + 1);
  const beforeQuery = ask === -1 ? beforeHash : beforeHash.slice(0, ask);
  const scheme = beforeQuery.indexOf('://') + 3;
  const slash = beforeQuery.indexOf('/', scheme);
  let authority = slash === -1 ? beforeQuery.slice(scheme) : beforeQuery.slice(scheme, slash);
  const path = slash === -1 ? '' : beforeQuery.slice(slash);
  const at = authority.lastIndexOf('@');
  if (at !== -1) authority = `${REDACTED}${authority.slice(at)}`;
  return (
    beforeQuery.slice(0, scheme) +
    authority +
    path +
    (query === undefined
      ? ''
      : `?${query
          .split('&')
          .map((pair) => {
            const eq = pair.indexOf('=');
            if (eq === -1) return pair === '' ? pair : REDACTED;
            return eq === pair.length - 1 ? pair : `${pair.slice(0, eq + 1)}${REDACTED}`;
          })
          .join('&')}`) +
    (hash === -1 ? '' : fragment === '' ? '#' : `#${REDACTED}`)
  );
}

/**
 * An event over MAX_EVENT_BYTES of JSON: its response, then its request, cut to the first 16 KiB of
 * their JSON (`{ truncated: true, bytes, head }`). An event under it is returned as is.
 */
export function capped<T extends { request?: unknown; response?: unknown }>(event: T): T {
  let kept = event;
  for (const part of ['response', 'request'] as const) {
    if (byteLength(JSON.stringify(kept)) <= MAX_EVENT_BYTES) return kept;
    const value = kept[part];
    if (value === undefined) continue;
    const json = JSON.stringify(value);
    kept = {
      ...kept,
      [part]: { truncated: true, bytes: byteLength(json), head: json.slice(0, HEAD_BYTES) },
    } as T;
  }
  return kept;
}

/** `text` up to its last character that ends a run (RUN_END), or empty when it has none. */
function withoutLastRun(text: string): string {
  for (let at = text.length - 1; at >= 0; at--) {
    if (RUN_END.test(text.charAt(at))) return text.slice(0, at + 1);
  }
  return '';
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, 'utf8');
}
