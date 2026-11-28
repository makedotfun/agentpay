import { homedir } from 'node:os';
import { describe, expect, it } from 'vitest';
import type { KeyMatcher } from './api.ts';
import { capped, holdsKey, maskHeld, REDACTED, redactText, scrub } from './mask.ts';
import { MAX_EVENT_BYTES } from './schema.ts';

/**
 * A matcher holding one key: `text` wherever it sits in a string, and `bytes` as an array or a
 * byte array. A stand-in for the wallet's fingerprint matcher, which this package cannot import.
 */
function matcherOf(text: string, bytes: readonly number[]): KeyMatcher {
  return {
    find(raw) {
      const spans: { start: number; end: number }[] = [];
      for (let at = raw.indexOf(text); at !== -1; at = raw.indexOf(text, at + 1)) {
        spans.push({ start: at, end: at + text.length });
      }
      return spans;
    },
    findInValue(value) {
      const list = value instanceof Uint8Array ? [...value] : value;
      if (!Array.isArray(list) || list.length !== bytes.length) return undefined;
      return list.every((byte, index) => byte === bytes[index]) ? { wallet: 'w' } : undefined;
    },
  };
}

// Built at run time: key-shaped fixtures, none of them a real key.
const HELD = `Hk${'7Q'.repeat(20)}xZ`;
const HELD_BYTES = Array.from({ length: 32 }, (_, i) => (i * 7 + 3) % 256);

describe('scrub', () => {
  it('redacts credential keys at any depth, in JSON inside strings too, and writes the home dir as ~', () => {
    const value = {
      headers: { authorization: 'Bearer a', cookie: 'c', 'content-type': 'json' },
      nested: [{ password: 'p', keep: 1 }],
      text: JSON.stringify({
        error: { code: 'CONFIG', message: `${homedir()}/.agentpay/k is mode 0644` },
      }),
      signature: '0xabc',
    };

    expect(scrub(value)).toEqual({
      headers: { authorization: REDACTED, cookie: REDACTED, 'content-type': 'json' },
      nested: [{ password: REDACTED, keep: 1 }],
      text: JSON.stringify({ error: { code: 'CONFIG', message: '~/.agentpay/k is mode 0644' } }),
      signature: REDACTED,
    });
  });

  it("keeps only the byte length of a wire, transaction, message, signature or signed value in a tool call's payload, and of a why anywhere", () => {
    const wire = Buffer.from('a signed transaction').toString('base64');
    const payload = {
      transaction: wire,
      nested: [{ wire, signature: '5'.repeat(88), signed: [1, 2, 3], keep: 'yes' }],
      text: JSON.stringify({ error: { code: 'CONFIG', message: 'héllo' }, why: 'pay x.test' }),
      signed_transaction: { wire },
      signedTx: wire,
      'x-signature': 'abc',
    };
    const lengths = {
      transaction: { bytes: wire.length },
      nested: [
        {
          wire: { bytes: wire.length },
          signature: { bytes: 88 },
          signed: { bytes: 3 },
          keep: 'yes',
        },
      ],
      text: JSON.stringify({
        error: { code: 'CONFIG', message: { bytes: 6 } },
        why: { bytes: 10 },
      }),
      signed_transaction: { bytes: Buffer.byteLength(JSON.stringify({ wire })) },
      signedTx: { bytes: wire.length },
      'x-signature': { bytes: 3 },
    };

    expect(
      scrub(
        { name: 'agentpay_status', arguments: payload },
        'agentpay_status',
        undefined,
        'request',
      ),
    ).toEqual({ name: 'agentpay_status', arguments: lengths });
    expect(
      scrub(
        { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload },
        'agentpay_status',
        undefined,
        'result',
      ),
    ).toEqual({
      content: [{ type: 'text', text: JSON.stringify(lengths) }],
      structuredContent: lengths,
    });
    // Outside a tool call's payload only the why goes; the signature is a credential name.
    expect(scrub({ message: 'héllo', why: 'pay x.test', signature: 'abc' })).toEqual({
      message: 'héllo',
      why: { bytes: 10 },
      signature: REDACTED,
    });
  });

  it("keeps agentpay_exit's signed batch out, and its shape in", () => {
    const answer = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            phase: 'initiate',
            data: '0x12',
            batch: { calls: [] },
            amount: '1',
          }),
        },
      ],
    };

    expect(scrub(answer, 'agentpay_exit')).toEqual({
      content: [
        {
          type: 'text',
          text: JSON.stringify({ phase: 'initiate', data: REDACTED, batch: REDACTED, amount: '1' }),
        },
      ],
    });
  });

  it('logs a value nested past 32 levels as [too deep]', () => {
    let deep: unknown = 'bottom';
    for (let level = 0; level < 40; level += 1) deep = { next: deep };

    expect(JSON.stringify(scrub(deep))).toContain('"[too deep]"');
    expect(JSON.stringify(scrub(deep))).not.toContain('bottom');
  });

  it('masks a held key by value through the matcher: in text, as an array or byte array, and as a property name', () => {
    const matcher = matcherOf(HELD, HELD_BYTES);

    expect(
      scrub(
        {
          note: `the file holds ${HELD} and more`,
          body: JSON.stringify({ found: HELD, from: 'a file' }),
          list: [...HELD_BYTES],
          bytes: Uint8Array.from(HELD_BYTES),
          other: [1, 2, 3],
          [HELD]: 1,
        },
        undefined,
        matcher,
      ),
    ).toEqual({
      note: `the file holds ${REDACTED} and more`,
      body: JSON.stringify({ found: REDACTED, from: 'a file' }),
      list: REDACTED,
      bytes: REDACTED,
      other: [1, 2, 3],
      [REDACTED]: 1,
    });
  });

  it('with a matcher that finds nothing, scrubs exactly as without one', () => {
    const matcher = matcherOf(HELD, HELD_BYTES);
    const values: [unknown, string | undefined][] = [
      [
        { headers: { authorization: 'Bearer a' }, list: Array.from({ length: 32 }, (_, i) => i) },
        undefined,
      ],
      [{ text: `key 0x${'4c08a3f1'.repeat(8)} at https://x.test/?token=t` }, 'agentpay_fetch'],
      [
        { content: [{ type: 'text', text: JSON.stringify({ data: '0x12', amount: '1' }) }] },
        'agentpay_exit',
      ],
    ];

    for (const [value, tool] of values) {
      expect(scrub(value, tool, matcher)).toEqual(scrub(value, tool));
    }
  });
});

describe('maskHeld and holdsKey', () => {
  it('masks each span the matcher finds, and keeps the rest byte for byte', () => {
    const matcher = matcherOf(HELD, HELD_BYTES);

    expect(maskHeld(`a ${HELD} b ${HELD}`, matcher)).toBe(`a ${REDACTED} b ${REDACTED}`);
    expect(maskHeld('nothing held here', matcher)).toBe('nothing held here');
    expect(holdsKey(`{"k":"${HELD}"}`, matcher)).toBe(true);
    expect(holdsKey('nothing held here', matcher)).toBe(false);
  });

  it('masks overlapping spans once, from the first start to the last end', () => {
    const matcher: KeyMatcher = {
      find: () => [
        { start: 2, end: 6 },
        { start: 4, end: 8 },
        { start: 5, end: 7 },
      ],
      findInValue: () => undefined,
    };

    expect(maskHeld('ab0123456789', matcher)).toBe(`ab${REDACTED}6789`);
  });
});

describe('redactText', () => {
  // Built at run time: secret-shaped fixtures, none of them a real credential.
  const KEY = `0x${'4c08a3f1'.repeat(8)}`;
  const hex = (length: number) => '9a8b7c6d5e4f3a2b1c0d'.repeat(4).slice(0, length);
  const base64url = (text: string) => Buffer.from(text).toString('base64url');
  const JWT_FIXTURE = [
    base64url('{"alg":"HS256","typ":"JWT"}'),
    base64url('{"sub":"1234"}'),
    base64url('not-a-real-signature'),
  ].join('.');

  it("drops a URL's userinfo, query values and fragment, and keeps the rest byte for byte", () => {
    expect(
      redactText('see https://user:pw@api.example.test:8443/v1/data?token=abc&page=2&flag#frag.'),
    ).toBe(
      `see https://${REDACTED}@api.example.test:8443/v1/data?token=${REDACTED}&page=${REDACTED}&${REDACTED}#${REDACTED}`,
    );
    expect(redactText('wss://rpc.example.test/ws?empty=&x=1')).toBe(
      `wss://rpc.example.test/ws?empty=&x=${REDACTED}`,
    );
    expect(redactText('https://api.example.test/v1/agentpay-swap/quote')).toBe(
      'https://api.example.test/v1/agentpay-swap/quote',
    );
  });

  it('drops an RPC key in a URL path, with or without the scheme', () => {
    const alchemy = `AbCdEf${hex(6)}GhIjKl${hex(5)}_xyz`;
    const urls = [
      [
        `https://base-mainnet.g.alchemy.com/v2/${alchemy}`,
        'https://base-mainnet.g.alchemy.com/v2/',
      ],
      [`wss://base-mainnet.infura.io/ws/v3/${hex(32)}`, 'wss://base-mainnet.infura.io/ws/v3/'],
      [
        `https://wispy-holy-pine.base-mainnet.quiknode.pro/${hex(40)}/`,
        'https://wispy-holy-pine.base-mainnet.quiknode.pro/',
      ],
      [`https://rpc.ankr.com/base/${hex(64)}`, 'https://rpc.ankr.com/base/'],
      [`RPC at mainnet.infura.io/v3/${hex(32)} (down)`, 'RPC at mainnet.infura.io/v3/'],
    ] as const;
    for (const [raw, kept] of urls) {
      const redacted = redactText(raw);
      expect(redacted.startsWith(`${kept}${REDACTED}`)).toBe(true);
      expect(redacted).not.toContain(hex(16));
      expect(redacted).not.toContain(alchemy);
    }
  });

  it('drops a Bearer, Basic or Token credential, a JWT, and 32 bytes of hex wherever they sit', () => {
    expect(redactText('Authorization: Bearer opaque-value-123')).toBe(
      `Authorization: Bearer ${REDACTED}`,
    );
    expect(redactText(`basic: Basic ${base64url('user:password')}`)).toBe(
      `basic: Basic ${REDACTED}`,
    );
    expect(redactText(`Token ${hex(40)}`)).toBe(`Token ${REDACTED}`);
    expect(redactText(`session ${JWT_FIXTURE} expires`)).toBe(`session ${REDACTED} expires`);
    expect(redactText(`key ${KEY} and ${KEY.slice(2)}.`)).toBe(`key ${REDACTED} and ${REDACTED}.`);
  });

  it('keeps an address, longer calldata and ordinary prose', () => {
    const address = '0x00000000000000000000000000000000000e2e01';
    const calldata = `0xa9059cbb${'00'.repeat(64)}`;
    const prose = 'Paid 0.25 USDC to the payee at 2026-11-06T12:00:00Z; status: settled.';

    expect(redactText(address)).toBe(address);
    expect(redactText(calldata)).toBe(calldata);
    expect(redactText(prose)).toBe(prose);
  });

  it('drops a credential-named value in a form body or a header dump', () => {
    expect(redactText('grant_type=refresh&refresh_token=r-123&client_id=app')).toBe(
      `grant_type=refresh&refresh_token=${REDACTED}&client_id=app`,
    );
    expect(redactText('x-api-key: k-456\npassword=p-789')).toBe(
      `x-api-key: ${REDACTED}\npassword=${REDACTED}`,
    );
    expect(redactText('{"apiKey": "cut-short')).toBe(`{"apiKey": "${REDACTED}`);
  });

  it('applies inside scrub to every string, a third-party response body included', () => {
    const answer = {
      content: [
        {
          type: 'text',
          text: JSON.stringify({
            status: 200,
            headers: { location: 'https://cb.example.test/done?code=oauth-code-1' },
            body: `<p>your key: ${KEY}</p><a href="https://x.test/?sig=abc">x</a>`,
          }),
        },
      ],
    };

    const scrubbed = JSON.stringify(scrub(answer, 'agentpay_fetch'));

    for (const secret of ['oauth-code-1', KEY.slice(2), 'sig=abc']) {
      expect(scrubbed).not.toContain(secret);
    }
    expect(scrubbed).toContain('https://cb.example.test/done?code=');
  });
});

describe('the masking cost of a peer’s text', () => {
  /**
   * Texts built so that a pattern written plainly tries again from every word boundary of one
   * long run, each try scanning the rest of the run: the cost of the square of the length.
   */
  const SHAPES: Record<string, (length: number) => string> = {
    'a-a-a-': (n) => 'a-'.repeat(n / 2),
    'a.a.a.': (n) => 'a.'.repeat(n / 2),
    'eyJ-eyJ-': (n) => 'eyJ-'.repeat(n / 4),
    'a-a- then = ;': (n) => `${'a-'.repeat(n / 2 - 2)}= ;`,
    'a: a: a:': (n) => 'a: '.repeat(Math.floor(n / 3)),
    'Bearer\\t': (n) => `Bearer${'\t'.repeat(58)}`.repeat(n / 64),
    // A tool call padded with spaces, a key in hex and in base58 after it: the MCP server's
    // signer-socket row sends this, and a pattern that opened on an empty run was tried at
    // every space, each try scanning the rest of the spaces.
    'spaces, then keys': (n) =>
      `${' '.repeat(n - 170)}${'4c08a3f1'.repeat(8)} ${'Hk7Q'.repeat(22)} given: x`.padEnd(n),
    'new lines': (n) => '\n'.repeat(n),
    'a run of quotes': (n) => '"'.repeat(n),
  };
  const KB = 1024;

  /** The fastest of `runs` timings of `work`, in milliseconds. */
  function fastest(work: () => unknown, runs = 5): number {
    let best = Number.POSITIVE_INFINITY;
    for (let run = 0; run < runs; run++) {
      const began = performance.now();
      work();
      best = Math.min(best, performance.now() - began);
    }
    return best;
  }

  /** Every regular-expression pass over a string while `work` runs, and the characters it read. */
  function passesOf(work: () => unknown): { passes: number; characters: number } {
    const replace = String.prototype.replace;
    let passes = 0;
    let characters = 0;
    String.prototype.replace = function (this: string, ...args: unknown[]) {
      if (args[0] instanceof RegExp) {
        passes++;
        characters += this.length;
      }
      return Reflect.apply(replace, this, args);
    } as typeof String.prototype.replace;
    try {
      work();
    } finally {
      String.prototype.replace = replace;
    }
    return { passes, characters };
  }

  for (const [name, shape] of Object.entries(SHAPES)) {
    it(`masks 256 KB of ${name} in work linear in its length`, () => {
      const short = shape(32 * KB);
      const long = shape(256 * KB);
      redactText(short);
      const small = fastest(() => redactText(short));
      const large = fastest(() => redactText(long));
      const said = `${name}: ${small.toFixed(2)} ms for 32 KB, ${large.toFixed(2)} ms for 256 KB`;
      // Eight times the text: about eight times the work when it is linear, sixty-four when each
      // boundary rescans. The 2 ms floor keeps a sub-millisecond timing from deciding it.
      expect(large, said).toBeLessThan(Math.max(small, 2 / 24) * 24);
      // A loose ceiling: plain, one such pattern took seconds at 32 KB and minutes at 256 KB.
      expect(large, said).toBeLessThan(500);
    });
  }

  it('still masks a credential that sits after a dash or a plus, as before', () => {
    const jwt = [
      Buffer.from('{"alg":"HS256","typ":"JWT"}').toString('base64url'),
      Buffer.from('{"sub":"1234"}').toString('base64url'),
      'c2lnbmF0dXJl',
    ].join('.');
    expect(redactText(`id-${jwt} next`)).toBe(`id-${REDACTED} next`);
    expect(redactText('clone git+https://u:pw@git.example.test/r.git')).toBe(
      `clone git+https://${REDACTED}@git.example.test/r.git`,
    );
    expect(redactText('x-my-password: hunter2, next')).toBe(`x-my-password: ${REDACTED}, next`);
    // A scheme or a name past any former bound is still read whole.
    const scheme = `${'s'.repeat(40)}+https`;
    expect(redactText(`${scheme}://h.test/?k=v`)).toBe(`${scheme}://h.test/?k=${REDACTED}`);
    const named = `${'n'.repeat(80)}_client_secret`;
    expect(redactText(`${named}=abc`)).toBe(`${named}=${REDACTED}`);
  });

  it('scrubs a tool call padded with spaces in work linear in the padding, and still masks its key', () => {
    const key = `0x${'4c08a3f1'.repeat(8)}`;
    const call = (pad: number) => ({
      arguments: { note: 'big', pad: ' '.repeat(pad), given: key },
    });
    const short = call(32 * KB);
    const long = call(256 * KB);
    scrub(short, 'agentpay_status', undefined, 'request');
    const small = fastest(() => scrub(short, 'agentpay_status', undefined, 'request'));
    const large = fastest(() => scrub(long, 'agentpay_status', undefined, 'request'));
    const said = `${small.toFixed(2)} ms for 32 KB of spaces, ${large.toFixed(2)} ms for 256 KB`;
    // Eight times the padding: about eight times the work. Opened on an empty run, the name=value
    // pattern took 650 ms at 32 KB of spaces and the signer-socket row ran past a minute.
    expect(large, said).toBeLessThan(Math.max(small, 2 / 24) * 24);
    expect(large, said).toBeLessThan(500);
    expect(scrub(long, 'agentpay_status', undefined, 'request')).toEqual({
      arguments: { note: 'big', pad: ' '.repeat(256 * KB), given: REDACTED },
    });
  });

  it('masks a string longer than one event only to just past one event, whatever its length', () => {
    const huge = `${'a-'.repeat(5 * 1024 * KB)}`;
    let out: unknown;
    const { passes, characters } = passesOf(() => {
      out = scrub({ text: huge });
    });
    const text = (out as { text: string }).text;
    // Every shape rule read the cut alone: six passes of at most one event's characters and one.
    expect(passes).toBeGreaterThanOrEqual(6);
    expect(characters).toBeLessThanOrEqual(passes * (MAX_EVENT_BYTES + 1));
    // Still longer than an event may be: the recorder cuts the event to its head, as it did.
    expect(text.length).toBe(MAX_EVENT_BYTES + 1);
    expect(capped({ method: 'm', response: { text } }).response).toMatchObject({
      truncated: true,
    });
    // A string under one event is masked whole, as before.
    const under = `${'b '.repeat(100 * KB)}token=abc`;
    expect(scrub({ text: under })).toEqual({ text: `${'b '.repeat(100 * KB)}token=${REDACTED}` });
  });

  it('a cut text the shape rules shrank under one event loses its last run, never a part of a secret', () => {
    // The cut lands 27 characters into a 32-byte hex key, after a value the rules shrink to nothing.
    const key = `0x${'4c08a3f1'.repeat(8)}`;
    const raw = `password=${'v'.repeat(MAX_EVENT_BYTES - 40)} key ${key} tail`;
    expect(raw.slice(0, MAX_EVENT_BYTES + 1).endsWith(key.slice(0, 27))).toBe(true);
    const text = (scrub({ text: raw }) as { text: string }).text;
    expect(text).toBe(`password=${REDACTED} key `);
    expect(text).not.toContain('4c08a3f1');
  });
});

describe('capped', () => {
  it('returns an event under MAX_EVENT_BYTES as it is', () => {
    const event = { method: 'tools/call', request: { name: 't' }, response: { ok: true } };

    expect(capped(event)).toBe(event);
  });

  it('cuts the response to its head first, then the request, until the event fits', () => {
    const huge = 'x'.repeat(MAX_EVENT_BYTES + 1);
    const responseOnly = capped({ method: 'm', request: { name: 't' }, response: { text: huge } });

    expect(responseOnly.request).toEqual({ name: 't' });
    expect(responseOnly.response).toEqual({
      truncated: true,
      bytes: Buffer.byteLength(JSON.stringify({ text: huge })),
      head: JSON.stringify({ text: huge }).slice(0, 16 * 1024),
    });
    expect(Buffer.byteLength(JSON.stringify(responseOnly))).toBeLessThan(MAX_EVENT_BYTES);

    const both = capped({ method: 'm', request: { text: huge }, response: { text: huge } });

    expect(both.request).toMatchObject({ truncated: true, bytes: expect.any(Number) });
    expect(both.response).toMatchObject({ truncated: true, bytes: expect.any(Number) });
    expect(Buffer.byteLength(JSON.stringify(both))).toBeLessThan(MAX_EVENT_BYTES);
  });
});
