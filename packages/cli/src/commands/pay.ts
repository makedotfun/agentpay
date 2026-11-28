import { readFileSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type { FailureAnswer } from '@agentpay/solana/contract';
import {
  type Command,
  type CommandCall,
  payFailureLine,
  refuse,
  requiredFlag,
  stringFlag,
} from '../frame.ts';

/**
 * `pay <url> --max-price N [--method M] [--header K:V]... [--data @file] [--wallet W]`: one HTTP
 * request that pays its x402 402 within `--max-price` (USDC, `0.25`) and the caps, through the
 * wallet service's `pay`. The line is the service's answer as it is (`PayAnswer`): the payee's
 * `status`, `status_text` and `headers` (each cut, control characters replaced), the `body` in
 * `body_encoding` (`utf8` for a textual type, its control characters other than tab, CR and LF
 * replaced; else `base64`), read with no deadline on the whole: up to the service's size cap, and
 * while no 30 s pass without a byte. A body cut is `truncated`, `truncated_by` saying what cut it
 * (`size`: the cap, the rest never read; `idle`: 30 s with no byte, the body what had arrived),
 * with `body_bytes` the length the payee declared where it covers what was read, else, at the
 * cap, the bytes read (a lower bound). Then the payments it made (`paid`) or the payee answered
 * with a 402 (`unsettled`).
 *
 * `--method` defaults to `POST` with `--data` and `GET` without, as curl does. `--header` may be
 * given more than once; a name given twice is sent once with its values joined by `, `. `--data`
 * takes `@<file>`: the file's UTF-8 text is the request body, as it is.
 *
 * A refusal is the contract's failure line: `insufficient_funds`,
 * `no_payable_offer`, `payee_refused` (exit 4), `payee_unreachable` (exit 1), the gate's exit 5
 * for an origin held for the owner, exit 7 over `--max-price` or the caps. A final 402 nothing was
 * sent for is never answered as the payee's: an MPP or x402 version 1 challenge, or
 * a 402 with nothing the wallet can read, is `no_payable_offer`. No refusal repeats a header, the
 * URL or the data's path as given. `payee_unreachable` after a payment was sent names it under
 * `payment_ids`, says it is counted against the limits, and says what a retry does.
 *
 * A refusal a payee's relay answered also carries `peer`, `{ status, code, detail? }`: the relay's
 * status, code and own sentence (cut to 300 characters, control characters replaced), the relay's
 * words as data, never part of `why`. The frame holds `pay`'s refusal to pay's own failure schema
 * (`PayFailureAnswerSchema`: the signer contract's line, `peer` beside it), and every other verb's
 * to the contract's line alone.
 */

/** The most bytes a `--data` file may hold. */
export const DATA_MAX_BYTES = 1_048_576;

/** The values of a flag the spec lets be given more than once, in argv order. */
export interface RepeatedCall extends CommandCall {
  readonly repeated: Readonly<Record<string, readonly string[]>>;
}

/** Every value given to a repeatable flag, in order; none for a call without them. */
export function repeatedFlag(call: CommandCall, name: string): readonly string[] {
  const repeated = 'repeated' in call ? (call as RepeatedCall).repeated : undefined;
  const values = repeated?.[name];
  if (values !== undefined) return values;
  const one = stringFlag(call, name);
  return one === undefined ? [] : [one];
}

const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;

export const payCommand: Command = {
  name: 'pay',
  spec: {
    flags: {
      'max-price': {
        type: 'string',
        required: true,
        meaning: 'the most this request may pay, in USDC (0.25)',
      },
      method: {
        type: 'string',
        meaning: 'the HTTP method; default POST with --data, else GET',
      },
      header: {
        type: 'string',
        repeat: true,
        meaning: 'a request header as Name:value; give it once per header',
      },
      data: {
        type: 'string',
        meaning: '@<file>: the request body, the file’s UTF-8 text as it is',
      },
      wallet: {
        type: 'string',
        meaning: 'the Solana wallet to pay from (its name or address); default the one in use',
      },
    },
    exclusive: [],
    stdin: 'none',
    positionals: 'one',
  },
  run: async (call) => {
    const read = headersOf(repeatedFlag(call, 'header'));
    if (!('headers' in read)) return read;
    const { headers } = read;
    const body = dataOf(call);
    if (typeof body === 'object') return body;
    const method = stringFlag(call, 'method') ?? (body === undefined ? 'GET' : 'POST');
    const wallet = stringFlag(call, 'wallet');
    const answer = await call.service.pay({
      url: call.positionals[0] ?? '',
      method,
      maxPrice: requiredFlag(call, 'max-price'),
      ...(Object.keys(headers).length === 0 ? {} : { headers }),
      ...(body === undefined ? {} : { body }),
      ...(wallet === undefined ? {} : { wallet }),
    });
    return answer.ok ? answer : payFailureLine(answer);
  },
};

/**
 * `--header Name:value` each, as one record: the name is an HTTP token, the value is trimmed and
 * on one line. A name given twice keeps both values, joined by `, ` (RFC 9110 section 5.3). A
 * refusal names the flag, never what was given.
 */
function headersOf(given: readonly string[]): { headers: Record<string, string> } | FailureAnswer {
  const headers: Record<string, string> = {};
  const names = new Map<string, string>();
  for (const text of given) {
    const colon = text.indexOf(':');
    const name = colon < 0 ? '' : text.slice(0, colon).trim();
    const value = colon < 0 ? '' : text.slice(colon + 1).trim();
    if (!HEADER_NAME.test(name) || /[\r\n\0]/.test(value)) {
      return refuse(
        'usage',
        'a --header given is not Name:value: an HTTP token before the colon, one line after it',
      );
    }
    const key = name.toLowerCase();
    const first = names.get(key);
    if (first === undefined) {
      names.set(key, name);
      headers[name] = value;
    } else {
      headers[first] = `${headers[first]}, ${value}`;
    }
  }
  return { headers };
}

/**
 * `--data @<file>`: the file's text, or exit 2 when it is not `@`-led, cannot be read, is larger
 * than `DATA_MAX_BYTES` or is not UTF-8. Undefined when `--data` is absent.
 */
function dataOf(call: CommandCall): string | FailureAnswer | undefined {
  const value = stringFlag(call, 'data');
  if (value === undefined) return undefined;
  if (!value.startsWith('@') || value.length < 2) {
    return refuse('usage', '--data takes @<file>: a file holding the request body');
  }
  const path = resolve(call.cwd, value.slice(1));
  let bytes: Buffer;
  try {
    const stat = statSync(path);
    if (!stat.isFile()) return refuse('usage', `--data ${path} is not a regular file`);
    if (stat.size > DATA_MAX_BYTES) {
      return refuse('usage', `--data ${path} holds more than ${DATA_MAX_BYTES} bytes`);
    }
    bytes = readFileSync(path);
  } catch (error) {
    // Nothing readable is there: the value may be anything an agent typed.
    return refuse(
      'usage',
      `--data takes @<file>, and no file can be read at the path given: ${(error as NodeJS.ErrnoException).code ?? 'error'}`,
    );
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return refuse('usage', `--data ${path} is not UTF-8 text: pay sends a text body`);
  }
}
