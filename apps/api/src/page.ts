// GET /docs for a browser: docs/index.md as an HTML page, with a lookup of the wallets an install
// registered, and GA4's gtag when a measurement id is set. Agents keep getting the markdown. The
// landing page at / is landing.ts.
import { gtagSnippet } from './ga4.ts';

/** The markdown docs/index.md is written in: ATX headings, paragraphs, lists, tables, fences. */
export function renderMarkdown(markdown: string): string {
  const lines = markdown.replaceAll('\r\n', '\n').split('\n');
  const out: string[] = [];
  let i = 0;
  const at = (n: number): string => lines[n] ?? '';
  const startsBlock = (line: string): boolean =>
    /^#{1,6}\s/.test(line) ||
    /^```/.test(line) ||
    /^[-*]\s/.test(line) ||
    /^\d+\.\s/.test(line) ||
    /^\|/.test(line);

  while (i < lines.length) {
    const line = at(i);
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
    if (heading !== null) {
      const level = (heading[1] as string).length;
      const text = heading[2] as string;
      out.push(`<h${level} id="${slug(text)}">${inline(text)}</h${level}>`);
      i += 1;
      continue;
    }
    if (/^```/.test(line)) {
      const body: string[] = [];
      i += 1;
      while (i < lines.length && !/^```/.test(at(i))) {
        body.push(at(i));
        i += 1;
      }
      i += 1;
      out.push(`<pre><code>${escapeHtml(body.join('\n'))}</code></pre>`);
      continue;
    }
    if (/^\|/.test(line) && /^\|?\s*:?-{3,}/.test(at(i + 1))) {
      const head = cells(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && /^\|/.test(at(i))) {
        rows.push(cells(at(i)));
        i += 1;
      }
      out.push(
        `<table><thead><tr>${head.map((cell) => `<th>${inline(cell)}</th>`).join('')}</tr></thead>` +
          `<tbody>${rows.map((row) => `<tr>${row.map((cell) => `<td>${inline(cell)}</td>`).join('')}</tr>`).join('')}</tbody></table>`,
      );
      continue;
    }
    const item = /^([-*]|\d+\.)\s+(.*)$/.exec(line);
    if (item !== null) {
      const ordered = /\d/.test(item[1] as string);
      const marker = ordered ? /^\d+\.\s+(.*)$/ : /^[-*]\s+(.*)$/;
      const items: string[] = [];
      while (i < lines.length) {
        const start = marker.exec(at(i));
        if (start === null) break;
        const parts = [start[1] as string];
        i += 1;
        while (i < lines.length && /^\s+\S/.test(at(i))) {
          parts.push(at(i).trim());
          i += 1;
        }
        items.push(`<li>${inline(parts.join(' '))}</li>`);
      }
      const tag = ordered ? 'ol' : 'ul';
      out.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }
    const paragraph: string[] = [];
    while (
      i < lines.length &&
      at(i).trim() !== '' &&
      (paragraph.length === 0 || !startsBlock(at(i)))
    ) {
      paragraph.push(at(i).trim());
      i += 1;
    }
    out.push(`<p>${inline(paragraph.join(' '))}</p>`);
  }
  return out.join('\n');
}

/** Code spans, then **bold** and [links](href) outside them; everything else escaped. */
function inline(text: string): string {
  return text
    .split(/(`[^`]+`)/)
    .map((part) => {
      if (/^`[^`]+`$/.test(part)) return `<code>${escapeHtml(part.slice(1, -1))}</code>`;
      return escapeHtml(part)
        .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match, label: string, href: string) =>
          safeHref(href) ? `<a href="${href}">${label}</a>` : label,
        );
    })
    .join('');
}

/** A relative path, an anchor or an http(s) or mailto URL: never javascript: or data:. */
function safeHref(href: string): boolean {
  const scheme = /^([a-z][a-z0-9+.-]*):/i.exec(href);
  return (
    scheme === null || ['http', 'https', 'mailto'].includes((scheme[1] as string).toLowerCase())
  );
}

function cells(row: string): string[] {
  return row
    .trim()
    .replace(/^\|/, '')
    .replace(/\|$/, '')
    .split('|')
    .map((cell) => cell.trim());
}

function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

export function escapeHtml(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

// The lookup runs in the page: GET /v1/wallets/<install id>, rendered as text nodes only.
const LOOKUP = `<section id="wallets">
<h2>Your wallets</h2>
<p>agentpay-mcp keeps its wallets on your machine. An address is listed here only once the agent calls <code>agentpay_wallet_register</code>, under a random install id; <code>agentpay_wallet_list</code> answers that id and its lookup URL, and agents read it at <code>GET /v1/wallets/&lt;install id&gt;</code>. Addresses only: keys never leave the machine.</p>
<form id="lookup"><input id="install" name="install" placeholder="install id" size="40" pattern="[0-9a-fA-F-]{36}" required> <button type="submit">Look up</button></form>
<ul id="found"></ul>
<script>
document.getElementById('lookup').addEventListener('submit', async (event) => {
  event.preventDefault();
  const list = document.getElementById('found');
  list.replaceChildren();
  const id = document.getElementById('install').value.trim();
  const show = (text) => { const li = document.createElement('li'); li.textContent = text; list.append(li); };
  try {
    const res = await fetch('/v1/wallets/' + encodeURIComponent(id));
    const body = await res.json();
    if (!res.ok) return show(body.detail || 'lookup failed');
    if (body.wallets.length === 0) return show('no wallet registered under this id');
    for (const w of body.wallets) show(w.address + (w.label ? ' (' + w.label + ')' : '') + ', since ' + w.registeredAt);
  } catch (error) {
    show(String(error));
  }
});
</script>
</section>`;

export interface PageOptions {
  /** GA4: tags the page with gtag.js when set. */
  measurementId?: string | undefined;
}

export function renderPage(markdown: string, options: PageOptions = {}): string {
  const gtag = options.measurementId === undefined ? '' : `${gtagSnippet(options.measurementId)}\n`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>agentpay docs</title>
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="alternate" type="text/markdown" href="/docs">
<link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt">
${gtag}<style>
body { font: 16px/1.55 system-ui, sans-serif; max-width: 46rem; margin: 2rem auto; padding: 0 1rem; color: #111; }
code, pre { font: 14px ui-monospace, monospace; background: #f3f3f3; }
code { padding: 0 .2em; }
pre { padding: .8rem; overflow-x: auto; }
table { border-collapse: collapse; }
th, td { border: 1px solid #ddd; padding: .3rem .6rem; text-align: left; vertical-align: top; }
input { font: inherit; }
</style>
</head>
<body>
<p><a href="/">agentpay.gg</a></p>
<main>
${renderMarkdown(markdown)}
${LOOKUP}
<p>For agents: <a href="/llms.txt">llms.txt</a>.</p>
</main>
</body>
</html>
`;
}
