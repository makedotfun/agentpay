// Renders the README's images into docs/assets: node docs/assets/render.mjs
// The hero is drawn from live-smoke.log beside this file: a verbatim copy of the TAP output of
// the live-smoke surface's run on Base mainnet with real funds.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const LOG = join(here, 'live-smoke.log');

const SANS = '-apple-system, BlinkMacSystemFont, Segoe UI, Helvetica, Arial, sans-serif';
const MONO = 'ui-monospace, SFMono-Regular, Menlo, Consolas, Liberation Mono, monospace';

const THEMES = {
  dark: {
    bg: '#0d1117',
    panel: '#161b22',
    node: '#1c2128',
    border: '#30363d',
    text: '#e6edf3',
    dim: '#8b949e',
    green: '#3fb950',
    blue: '#58a6ff',
    amber: '#d29922',
    red: '#f85149',
    chip: '#21262d',
  },
  light: {
    bg: '#ffffff',
    panel: '#f6f8fa',
    node: '#ffffff',
    border: '#d0d7de',
    text: '#1f2328',
    dim: '#59636e',
    green: '#1a7f37',
    blue: '#0969da',
    amber: '#9a6700',
    red: '#cf222e',
    chip: '#eaeef2',
  },
};

const esc = (s) =>
  String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

function svg(width, height, label, body) {
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(label)}">
${body}
</svg>
`;
}

function text(x, y, s, { size = 13, fill, weight, family = SANS, anchor, opacity } = {}) {
  const attrs = [
    `x="${x}"`,
    `y="${y}"`,
    `font-family="${family}"`,
    `font-size="${size}"`,
    `fill="${fill}"`,
  ];
  if (weight) attrs.push(`font-weight="${weight}"`);
  if (anchor) attrs.push(`text-anchor="${anchor}"`);
  if (opacity) attrs.push(`opacity="${opacity}"`);
  return `<text ${attrs.join(' ')}>${esc(s)}</text>`;
}

// A run of differently coloured pieces on one line: [[text, fill, weight?], ...].
function spans(x, y, parts, { size = 13, family = SANS } = {}) {
  const inner = parts
    .map(
      ([s, fill, weight]) =>
        `<tspan fill="${fill}"${weight ? ` font-weight="${weight}"` : ''}>${esc(s)}</tspan>`,
    )
    .join('');
  return `<text x="${x}" y="${y}" font-family="${family}" font-size="${size}" xml:space="preserve">${inner}</text>`;
}

// ---------------------------------------------------------------------------------------------
// Hero: the live-smoke run on Base mainnet, as the terminal printed it.

function duration(ms) {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}m ${String(s % 60).padStart(2, '0')}s`;
}

const shortHash = (h) => `${h.slice(0, 10)}…${h.slice(-4)}`;

function heroLines() {
  const lines = [];
  for (const raw of readFileSync(LOG, 'utf8').split('\n')) {
    const pass = raw.match(/^✔ (.*) \(([\d.]+)ms\)$/);
    if (pass) {
      lines.push({ kind: 'pass', name: pass[1], ms: Number(pass[2]) });
      continue;
    }
    const tx = raw.match(/^\[live-smoke\] (.*): https:\/\/basescan\.org\/tx\/(0x[0-9a-f]{64})$/);
    if (tx) {
      lines.push({ kind: 'tx', what: tx[1], hash: tx[2] });
      continue;
    }
    const info = raw.match(/^ℹ (tests|pass|fail|duration_ms) (.*)$/);
    if (info) lines.push({ kind: 'info', key: info[1], value: info[2] });
    if (raw === 'exit=0') lines.push({ kind: 'exit', value: raw });
  }
  return lines;
}

function hero(theme) {
  const t = THEMES[theme];
  const W = 1000;
  const LH = 19;
  const size = 12.5;
  const charW = size * 0.61;
  const x0 = 28;
  const right = W - 28;
  const lines = heroLines();
  const passes = lines.filter((l) => l.kind === 'pass').length;
  if (passes !== 15) throw new Error(`expected 15 passing tests in ${LOG}, read ${passes}`);

  const body = [];
  let y = 76;
  const cmd = [
    ['$ ', t.green, '600'],
    ['AGENTPAY_LIVE_SMOKE=1 ', t.dim],
    ['node packages/e2e/src/surfaces/live-smoke.test.ts ', t.text],
    ['--confirm-mainnet', t.amber],
  ];
  body.push(spans(x0, y, cmd, { size, family: MONO }));
  y += LH * 1.5;

  const infos = [];
  for (const line of lines) {
    if (line.kind === 'pass') {
      const room = Math.floor((right - 70 - x0) / charW) - 2;
      const name =
        line.name.length > room ? `${line.name.slice(0, room - 1).trimEnd()}…` : line.name;
      body.push(
        spans(
          x0,
          y,
          [
            ['✔ ', t.green, '700'],
            [name, t.text],
          ],
          { size, family: MONO },
        ),
      );
      body.push(
        text(right, y, duration(line.ms), { size, fill: t.dim, family: MONO, anchor: 'end' }),
      );
      y += LH;
    } else if (line.kind === 'tx') {
      body.push(
        spans(
          x0,
          y,
          [
            ['  [live-smoke] ', t.dim],
            [`${line.what}: `, t.dim],
            [`basescan.org/tx/${shortHash(line.hash)}`, t.blue],
          ],
          { size, family: MONO },
        ),
      );
      y += LH;
    } else if (line.kind === 'info') {
      infos.push(line);
    } else if (line.kind === 'exit') {
      y += LH * 0.5;
      for (const info of infos) {
        const value =
          info.key === 'duration_ms'
            ? `${info.value}  (${duration(Number(info.value))})`
            : info.value;
        const fill = info.key === 'pass' ? t.green : t.text;
        body.push(
          spans(
            x0,
            y,
            [
              ['ℹ ', t.blue],
              [`${info.key} `, t.dim],
              [value, fill, '600'],
            ],
            { size, family: MONO },
          ),
        );
        y += LH;
      }
      body.push(spans(x0, y, [[line.value, t.green, '600']], { size, family: MONO }));
      y += LH;
    }
  }

  const H = y + 14;
  const chrome = [
    `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="12" fill="${t.bg}" stroke="${t.border}"/>`,
    `<path d="M0.5 40 V12.5 A12 12 0 0 1 12.5 0.5 H${W - 12.5} A12 12 0 0 1 ${W - 0.5} 12.5 V40 Z" fill="${t.panel}"/>`,
    `<line x1="0.5" y1="40" x2="${W - 0.5}" y2="40" stroke="${t.border}"/>`,
    `<circle cx="22" cy="20" r="6" fill="#ff5f57"/>`,
    `<circle cx="42" cy="20" r="6" fill="#febc2e"/>`,
    `<circle cx="62" cy="20" r="6" fill="#28c840"/>`,
    text(W / 2, 25, 'agentpay · live-smoke on Base mainnet (chainId 8453) · real funds', {
      size: 12.5,
      fill: t.dim,
      anchor: 'middle',
    }),
  ];
  return svg(
    W,
    H,
    'agentpay live-smoke run on Base mainnet: 15 of 15 tests pass',
    [...chrome, ...body].join('\n'),
  );
}

// ---------------------------------------------------------------------------------------------
// Use-case cards: a few boxes and arrows each.

function card(t, W, H, title, subtitle, body) {
  return [
    `<defs><marker id="arrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0 L10 5 L0 10 z" fill="${t.dim}"/></marker></defs>`,
    `<rect x="0.5" y="0.5" width="${W - 1}" height="${H - 1}" rx="12" fill="${t.panel}" stroke="${t.border}"/>`,
    text(24, 34, title, { size: 16, fill: t.text, weight: '600' }),
    text(24, 55, subtitle, { size: 12.5, fill: t.dim }),
    ...body,
  ].join('\n');
}

// A box with a bold title and up to three lines under it.
function node(t, x, y, w, h, title, lines = [], { accent, mono = [] } = {}) {
  const out = [
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="9" fill="${t.node}" stroke="${accent ?? t.border}"${accent ? ' stroke-width="1.5"' : ''}/>`,
    text(x + w / 2, y + 24, title, { size: 13.5, fill: t.text, weight: '600', anchor: 'middle' }),
  ];
  lines.forEach((line, i) => {
    out.push(
      text(x + w / 2, y + 44 + i * 17, line, {
        size: mono.includes(i) ? 11.5 : 12,
        fill: t.dim,
        anchor: 'middle',
        family: mono.includes(i) ? MONO : SANS,
      }),
    );
  });
  return out.join('\n');
}

function arrow(t, x1, y1, x2, y2, { dashed = false, color } = {}) {
  return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color ?? t.dim}" stroke-width="1.5"${dashed ? ' stroke-dasharray="5 4"' : ''} marker-end="url(#arrow)"/>`;
}

function elbow(t, d, { color } = {}) {
  return `<path d="${d}" fill="none" stroke="${color ?? t.dim}" stroke-width="1.5" marker-end="url(#arrow)"/>`;
}

function label(t, x, y, s, { fill, anchor = 'middle', size = 11.5, mono = false, weight } = {}) {
  return text(x, y, s, { size, fill: fill ?? t.dim, anchor, family: mono ? MONO : SANS, weight });
}

function chip(t, x, y, s, { fill, mono = true, size = 11.5 } = {}) {
  const w = Math.round(s.length * size * (mono ? 0.62 : 0.56) + 18);
  return {
    w,
    svg: [
      `<rect x="${x}" y="${y}" width="${w}" height="22" rx="11" fill="${t.chip}" stroke="${fill ?? t.border}"/>`,
      text(x + w / 2, y + 15, s, {
        size,
        fill: fill ?? t.text,
        anchor: 'middle',
        family: mono ? MONO : SANS,
      }),
    ].join('\n'),
  };
}

function footer(t, x, y, parts) {
  return spans(
    x,
    y,
    parts.map(([s, c]) => [s, c === 'dim' ? t.dim : c === 'text' ? t.text : t[c]]),
    {
      size: 12,
    },
  );
}

function usecasePaidData(theme) {
  const t = THEMES[theme];
  const W = 880;
  const H = 300;
  const body = [
    node(t, 24, 78, 210, 76, 'Research agent', ['createAgentpayFetch'], { mono: [0] }),
    node(t, 646, 78, 210, 76, 'Paid data API', ['serve() · $0.001 a call'], { mono: [0] }),
    node(t, 335, 186, 210, 76, 'Channel escrow', ['x402BatchSettlement'], {
      mono: [0],
      accent: t.blue,
    }),
    arrow(t, 238, 106, 640, 106, { color: t.green }),
    label(t, 439, 98, 'voucher #1, #2 … #n with each request · signed off chain, no tx', {
      fill: t.text,
    }),
    arrow(t, 642, 130, 238, 130, { dashed: true }),
    label(t, 439, 146, '200 + data, once the voucher checks out'),
    elbow(t, 'M129 158 V224 H331', { color: t.blue }),
    label(t, 234, 216, 'deposit once', { fill: t.text, weight: '600' }),
    label(t, 234, 241, 'ERC-3009, payee broadcasts'),
    elbow(t, 'M549 224 H751 V162', { color: t.blue }),
    label(t, 647, 216, 'close: claim what was used', { fill: t.text, weight: '600' }),
    label(t, 647, 241, 'the rest goes back to the agent'),
    footer(t, 24, 286, [
      ['One deposit (140,376 gas on mainnet), then ', 'dim'],
      ['every call is a signature', 'text'],
      ['. The agent needs no ETH: the payee sends both txs.', 'dim'],
    ]),
  ];
  return svg(
    W,
    H,
    'Research agent pays a data API per call from a prepaid channel',
    card(
      t,
      W,
      H,
      'Pay per call from a prepaid channel',
      'A research agent buys many small answers without a transaction per call.',
      body,
    ),
  );
}

function usecasePayAnyone(theme) {
  const t = THEMES[theme];
  const W = 880;
  const H = 268;
  const y = 84;
  const h = 96;
  const body = [
    node(t, 24, y, 180, h, 'Agent A', ['holds WETH', '0 USDC · 0 ETH']),
    node(t, 252, y, 180, h, "Payee's relayer", ['broadcasts the tx', 'pays the gas']),
    node(
      t,
      480,
      y,
      180,
      h,
      'Base',
      ['Calibur batch', 'Universal Router', 'WETH → USDC exact-out'],
      { accent: t.blue },
    ),
    node(t, 700, y, 156, h, 'Payee', ['receives exactly', '10.000000 USDC'], { accent: t.green }),
    arrow(t, 206, y + 48, 248, y + 48, { color: t.blue }),
    arrow(t, 434, y + 48, 476, y + 48, { color: t.blue }),
    arrow(t, 662, y + 48, 696, y + 48, { color: t.green }),
    label(t, 114, y + h + 26, 'signs typed data: one batch', { fill: t.text }),
    label(t, 114, y + h + 43, '+ a one-time EIP-7702 auth'),
    label(t, 342, y + h + 26, 'type-4 transaction', { fill: t.text }),
    label(t, 342, y + h + 43, 'bound to this executor'),
    label(t, 570, y + h + 26, 'swap and transfer', { fill: t.text }),
    label(t, 570, y + h + 43, 'in the same transaction'),
    label(t, 778, y + h + 26, 'checked on the receipt', { fill: t.text }),
    footer(t, 24, H - 16, [
      ['275,805 gas on mainnet for the swap and the first delegation, sent by the payee; ', 'dim'],
      ['its gas is priced into the USDC.', 'text'],
    ]),
  ];
  return svg(
    W,
    H,
    'An agent holding only WETH and no ETH pays another agent exactly 10 USDC',
    card(
      t,
      W,
      H,
      'Pay another agent exactly X',
      'Agent A owes 10 USDC, holds only WETH and has no ETH for gas.',
      body,
    ),
  );
}

function usecaseMonetize(theme) {
  const t = THEMES[theme];
  const W = 880;
  const H = 340;
  const ax = 130;
  const px = 720;
  const body = [
    node(t, 40, 76, 180, 44, 'Any x402 agent'),
    node(t, 600, 76, 240, 44, 'Your API + serve()', [], { accent: t.blue }),
    `<line x1="${ax}" y1="120" x2="${ax}" y2="316" stroke="${t.border}" stroke-dasharray="3 4"/>`,
    `<line x1="${px}" y1="120" x2="${px}" y2="316" stroke="${t.border}" stroke-dasharray="3 4"/>`,
    arrow(t, ax, 150, px - 4, 150),
    label(t, (ax + px) / 2, 143, 'GET /v1/fortune', { mono: true, fill: t.text }),
    arrow(t, px, 186, ax + 4, 186, { dashed: true, color: t.amber }),
    label(t, (ax + px) / 2, 179, '402 Payment Required: one price, three ways to pay', {
      fill: t.text,
    }),
  ];
  const chips = ['exact', 'batch-settlement', 'agentpay-swap'];
  const widths = chips.map((c) => chip(t, 0, 0, c).w);
  let cx = (ax + px) / 2 - (widths.reduce((a, b) => a + b, 0) + 16) / 2;
  for (const c of chips) {
    const made = chip(t, cx, 194, c, { fill: t.amber });
    body.push(made.svg);
    cx += made.w + 8;
  }
  body.push(
    arrow(t, ax, 242, px - 4, 242, { color: t.green }),
    label(t, (ax + px) / 2, 235, 'GET again with PAYMENT-SIGNATURE', { mono: true, fill: t.text }),
    `<rect x="${px - 118}" y="252" width="236" height="26" rx="6" fill="${t.chip}" stroke="${t.blue}"/>`,
    label(t, px, 269, 'payment settles, then your handler runs', { fill: t.text }),
    arrow(t, px, 296, ax + 4, 296, { dashed: true, color: t.green }),
    label(t, (ax + px) / 2, 289, '200 + PAYMENT-RESPONSE · your handler never runs unpaid', {
      fill: t.text,
    }),
  );
  return svg(
    W,
    H,
    'An Express API charges agents with serve(): 402, pay, settle, 200',
    card(
      t,
      W,
      H,
      'Charge agents for your API',
      'Price a route; agentpay answers the 402 and settles before your code runs.',
      body,
    ),
  );
}

function usecaseMcp(theme) {
  const t = THEMES[theme];
  const W = 880;
  const H = 282;
  const body = [
    node(t, 24, 82, 190, 92, 'Claude Code', ['or Codex, or any', 'MCP client']),
    node(
      t,
      300,
      82,
      260,
      92,
      'agentpay-mcp',
      ['key stays in this process', '0.25 USDC a call · 5 a day'],
      { accent: t.blue },
    ),
    node(t, 652, 82, 204, 92, 'Paid API', ['answers 402', 'x402 v2']),
    arrow(t, 218, 118, 296, 118),
    arrow(t, 296, 140, 218, 140, { dashed: true }),
    label(t, 257, 111, 'stdio'),
    arrow(t, 564, 128, 648, 128, { color: t.green }),
    label(t, 606, 120, 'pays', { fill: t.text }),
    chip(t, 300, 186, 'agentpay_fetch { url, maxPrice }', { fill: t.blue }).svg,
  ];
  const ok = chip(t, 24, 226, '✔ within budget', { fill: t.green, mono: false });
  const no = chip(t, 450, 226, '✕ over budget', { fill: t.red, mono: false });
  body.push(
    ok.svg,
    label(t, 24 + ok.w + 10, 241, 'pays and returns the body plus what it paid', {
      anchor: 'start',
      fill: t.text,
    }),
    no.svg,
    label(t, 450 + no.w + 10, 241, 'BUDGET_EXCEEDED, nothing signed', {
      anchor: 'start',
      mono: true,
      fill: t.text,
    }),
  );
  return svg(
    W,
    H,
    'Claude Code or Codex pays for an API through the local agentpay MCP server inside a budget',
    card(
      t,
      W,
      H,
      'Give a coding agent a wallet with a budget',
      'Claude Code or Codex calls paid APIs as tools; the budget is checked before anything is signed.',
      body,
    ),
  );
}

function usecaseRelay(theme) {
  const t = THEMES[theme];
  const W = 880;
  const H = 292;
  const body = [
    node(t, 24, 96, 196, 96, 'Agent', ['pay({ payee: relay,', 'receiver, amount })'], {
      mono: [0, 1],
    }),
    node(
      t,
      300,
      96,
      236,
      96,
      'Relay: serve()',
      ['relayThirdParty: true', 'fee: { to, bps: 25 }', 'broadcasts, holds nothing'],
      {
        mono: [0, 1],
        accent: t.blue,
      },
    ),
    node(t, 636, 76, 220, 62, 'Receiver', ['gets exactly amount'], { accent: t.green }),
    node(t, 636, 156, 220, 62, 'fee.to', ['max(minAmount, 25 bps) + gas']),
    arrow(t, 224, 144, 296, 144, { color: t.blue }),
    label(t, 260, 136, 'signs'),
    arrow(t, 540, 132, 632, 108, { color: t.green }),
    arrow(t, 540, 156, 632, 186),
    label(t, 586, 236, "one batch from the agent's own account: swap, then two transfers", {
      fill: t.text,
    }),
    footer(t, 24, H - 18, [
      ['Off by default. The fee is checked against the quote; a short one is refused as ', 'dim'],
      ['FEE_MISMATCH', 'text'],
      ['.', 'dim'],
    ]),
  ];
  return svg(
    W,
    H,
    'A relay pays any receiver for an agent and keeps a fee, never holding the value',
    card(
      t,
      W,
      H,
      'Run a relay that pays anyone for a fee',
      "A payee in relay mode sends an agent's payment to any receiver and keeps a fee.",
      body,
    ),
  );
}

// ---------------------------------------------------------------------------------------------
// Logo: payer and payee, one arc of money from the first to the second, on the house tile.

const GLYPH = [
  '<circle cx="14.7" cy="34" r="5.3" stroke="none"/>',
  '<circle cx="48.6" cy="34" r="5.3" stroke="none"/>',
  '<path d="M19.8 28 A14 14 0 0 1 43.3 29 M43.3 22 V29 H36.6" fill="none" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/>',
].join('');

const logoTile = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" role="img" aria-label="agentpay"><rect x="0.25" y="0.25" width="63.5" height="63.5" rx="15.75" fill="#0d0d0d" stroke="#3a3b40" stroke-width="0.5"/><g stroke="#136ee1" fill="#136ee1">${GLYPH}</g></svg>
`;

const out = {
  'logo-tile.svg': logoTile,
};
for (const theme of ['dark', 'light']) {
  out[`hero-${theme}.svg`] = hero(theme);
  out[`usecase-paid-data-${theme}.svg`] = usecasePaidData(theme);
  out[`usecase-pay-anyone-${theme}.svg`] = usecasePayAnyone(theme);
  out[`usecase-monetize-${theme}.svg`] = usecaseMonetize(theme);
  out[`usecase-mcp-${theme}.svg`] = usecaseMcp(theme);
  out[`usecase-relay-${theme}.svg`] = usecaseRelay(theme);
}
for (const [name, content] of Object.entries(out)) {
  writeFileSync(join(here, name), content);
  console.log(`wrote docs/assets/${name}`);
}
