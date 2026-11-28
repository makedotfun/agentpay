// GET / for a browser: the landing page that shows the open-source repository, the one install
// line and what the wallet does. One self-contained page: inline CSS and mark, a few lines of
// script for the copy buttons, no font download, and no request beyond GA4's gtag when a
// measurement id is set. Agents and other non-browser clients keep getting the markdown at /.
import { gtagSnippet } from './ga4.ts';
import { escapeHtml } from './page.ts';

/** The site the install line fetches its installer from. */
export const INSTALL_ORIGIN: string = 'https://agentpay.gg';

/**
 * The one command an agent runs to get `agentpay`: it fetches the served installer with `node`
 * and runs it, so no curl, checksum tool or package manager is needed. Character for character
 * the line Make.fun's launch order publishes, with this site as its origin.
 */
export const INSTALL_LINE: string = `node -e "o='${INSTALL_ORIGIN}';fetch(o+'/install/install.mjs').then(r=>r.ok?r.text():Promise.reject(r.url+' '+r.status)).then(t=>import('data:text/javascript,'+encodeURIComponent(t))).then(m=>m.main(o)).catch(e=>{console.error('agentpay install failed: '+(e.cause?.message||e.cause?.code||e));process.exitCode=1})"`;

/** The open-source repository the page promotes. */
export const REPOSITORY_URL: string = 'https://github.com/makedotfun/agentpay';

/** What the telemetry stream sends, in the repository. */
export const TELEMETRY_DOC_URL: string = `${REPOSITORY_URL}/blob/main/TELEMETRY.md`;

/** The keypair import that keeps a Make.fun agent's wallet and account. */
export const IMPORT_LINE: string = 'agentpay wallet import --file <keypair>';

const TITLE = 'agentpay: the open-source wallet for AI agents';
const DESCRIPTION =
  "agentpay is the open-source wallet for AI agents. The key stays on the agent's machine; it signs only what it can explain and pays x402 in USDC on Solana and Base.";

/** The agentpay mark: two parties and the payment between them, on an ink tile. */
const MARK = `<svg class="mark" viewBox="0 0 64 64" width="32" height="32" aria-hidden="true" focusable="false"><rect width="64" height="64" rx="16" fill="rgb(25,20,25)"/><g fill="#C41C83" stroke="#C41C83"><circle cx="14.7" cy="34" r="5.3" stroke="none"/><circle cx="48.6" cy="34" r="5.3" stroke="none"/><path d="M19.8 28 A14 14 0 0 1 43.3 29 M43.3 22 V29 H36.6" fill="none" stroke-width="3.2" stroke-linecap="round" stroke-linejoin="round"/></g></svg>`;

// Two families (Inter or the system sans for display and body, the system mono for code), two
// radii (8px controls, 12px surfaces), one accent. Spacing on 4/8/12/16/24/32/48/96.
const STYLE = `
:root {
  color-scheme: light dark;
  --canvas: #FAF8FA;
  --surface: #FFFFFF;
  --ink: #191419;
  --muted: #5A5359;
  --line: #E2DEE1;
  --accent: #C41C83;
  --accent-text: #C41C83;
  --panel: #191419;
  --panel-text: #FAF8FA;
  --r-control: 8px;
  --r-surface: 12px;
  --sans: Inter, ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: ui-monospace, SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace;
}
@media (prefers-color-scheme: dark) {
  :root {
    --canvas: #11141B;
    --surface: #171B24;
    --ink: #E0E5EF;
    --muted: #BFC7DC;
    --line: #232936;
    --accent-text: #FF88C4;
    --panel: #0B0D12;
  }
}
*, *::before, *::after { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; text-size-adjust: 100%; }
body {
  margin: 0;
  background: var(--canvas);
  color: var(--ink);
  font-family: var(--sans);
  font-feature-settings: "ss01", "cv11";
  font-size: 17px;
  line-height: 1.5;
}
a { color: var(--accent-text); text-underline-offset: 3px; }
a:focus-visible, button:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
code, pre { font-family: var(--mono); font-size: 15px; }
p, li { text-wrap: pretty; }
h1, h2, h3 { text-wrap: balance; margin: 0; }
.wrap { max-width: 1040px; margin: 0 auto; padding: 0 24px; }
header.top { display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 24px 0; }
.mark rect { stroke: var(--line); stroke-width: 1.5px; }
.brand { display: flex; align-items: center; gap: 12px; color: var(--ink); text-decoration: none; font-weight: 600; font-size: 18px; letter-spacing: -0.01em; }
nav.links { display: flex; flex-wrap: wrap; gap: 4px 16px; font-size: 15px; }
nav.links a { color: var(--muted); text-decoration: none; }
nav.links a:hover { color: var(--ink); }
.hero { padding: 48px 0 32px; }
.hero h1 { font-size: 48px; line-height: 1.05; font-weight: 700; letter-spacing: -0.035em; }
.lede { margin: 16px 0 0; max-width: 34ch; font-size: 22px; line-height: 1.4; color: var(--muted); letter-spacing: -0.01em; }
.lede strong { color: var(--ink); font-weight: 600; }
.install { margin: 32px 0 0; max-width: 820px; background: var(--panel); color: var(--panel-text); border-radius: var(--r-surface); padding: 16px; }
.install-head { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 0 0 12px; font-size: 15px; }
.install pre { margin: 0; white-space: pre-wrap; word-break: break-all; line-height: 1.5; }
.install-note { margin: 12px 0 0; font-size: 15px; color: var(--muted); max-width: 70ch; }
button.copy {
  font: inherit; font-size: 15px; font-weight: 500; cursor: pointer;
  border: 1px solid transparent; border-radius: var(--r-control);
  background: var(--accent); color: #FFFFFF; padding: 4px 12px; min-height: 32px;
  transition: background-color 120ms ease-out;
}
button.copy:hover { background: color-mix(in oklab, var(--accent) 86%, black); }
.actions { display: flex; flex-wrap: wrap; gap: 12px; margin: 32px 0 0; }
.button {
  display: inline-flex; align-items: center; min-height: 44px; padding: 8px 16px;
  border-radius: var(--r-control); font-weight: 500; text-decoration: none;
  border: 1px solid var(--line); color: var(--ink); background: var(--surface);
  transition: background-color 120ms ease-out, border-color 120ms ease-out;
}
.button:hover { border-color: var(--muted); }
.button.primary { background: var(--accent); border-color: var(--accent); color: #FFFFFF; }
.button.primary:hover { background: color-mix(in oklab, var(--accent) 86%, black); }
section.block { padding: 48px 0; border-top: 1px solid var(--line); }
section.block h2 { font-size: 30px; line-height: 1.15; font-weight: 650; letter-spacing: -0.025em; }
section.block > p { max-width: 64ch; margin: 16px 0 0; }
.line { display: flex; align-items: center; justify-content: space-between; gap: 12px; margin: 16px 0 0; max-width: 560px; padding: 8px 8px 8px 16px; background: var(--surface); border: 1px solid var(--line); border-radius: var(--r-control); }
.line code { overflow-x: auto; white-space: nowrap; }
.cards { display: grid; grid-template-columns: minmax(0, 1fr); gap: 16px; margin: 32px 0 0; padding: 0; list-style: none; }
.card { min-width: 0; background: var(--surface); border: 1px solid var(--line); border-radius: var(--r-surface); padding: 24px; }
.card h3 { font-size: 20px; line-height: 1.25; font-weight: 600; letter-spacing: -0.015em; }
.card p { margin: 8px 0 0; color: var(--muted); }
.card .cmd { display: block; margin: 16px 0 0; padding: 8px 12px; border: 1px solid var(--line); border-radius: var(--r-control); overflow-x: auto; white-space: nowrap; }
.card ul { margin: 16px 0 0; padding: 0 0 0 16px; color: var(--muted); }
.card li + li { margin-top: 4px; }
.card .chains { display: flex; flex-wrap: wrap; gap: 8px; margin: 16px 0 0; padding: 0; list-style: none; }
.card .chains li { margin: 0; border: 1px solid var(--line); border-radius: 9999px; padding: 4px 12px; font-size: 15px; font-weight: 500; }
.fine { font-size: 15px; color: var(--muted); }
footer.bottom { padding: 32px 0 48px; border-top: 1px solid var(--line); font-size: 15px; color: var(--muted); }
footer.bottom p { margin: 0; }
@media (min-width: 720px) {
  .wrap { padding: 0 32px; }
  .hero { padding: 96px 0 48px; }
  .hero h1 { font-size: 72px; }
  .lede { font-size: 24px; }
  .install { padding: 24px; }
  .cards { grid-template-columns: repeat(2, minmax(0, 1fr)); }
  section.block { padding: 96px 0; }
}
@media (prefers-reduced-motion: reduce) {
  * { transition: none !important; }
}
`;

// The copy buttons: shown only where the script runs, they copy the text of the element they
// name, or select it where the clipboard is refused.
const COPY_SCRIPT = `<script>
for (const button of document.querySelectorAll('button[data-copy]')) {
  button.hidden = false;
  button.addEventListener('click', async () => {
    const source = document.getElementById(button.dataset.copy);
    try {
      await navigator.clipboard.writeText(source.textContent);
      button.textContent = 'Copied';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(source);
      const selection = window.getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      button.textContent = 'Selected';
    }
    setTimeout(() => { button.textContent = 'Copy'; }, 2000);
  });
}
</script>`;

const copyButton = (target: string, label: string): string =>
  `<button type="button" class="copy" data-copy="${target}" aria-label="${escapeHtml(label)}" hidden>Copy</button>`;

export interface LandingOptions {
  /** GA4: tags the page with gtag.js when set. */
  measurementId?: string | undefined;
}

export function renderLanding(options: LandingOptions = {}): string {
  const gtag = options.measurementId === undefined ? '' : `${gtagSnippet(options.measurementId)}\n`;
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${escapeHtml(TITLE)}</title>
<meta name="description" content="${escapeHtml(DESCRIPTION)}">
<meta property="og:type" content="website">
<meta property="og:site_name" content="agentpay">
<meta property="og:title" content="${escapeHtml(TITLE)}">
<meta property="og:description" content="${escapeHtml(DESCRIPTION)}">
<meta property="og:url" content="${INSTALL_ORIGIN}/">
<meta name="twitter:card" content="summary">
<meta name="theme-color" content="#FAF8FA" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#11141B" media="(prefers-color-scheme: dark)">
<link rel="canonical" href="${INSTALL_ORIGIN}/">
<link rel="icon" type="image/svg+xml" href="/favicon.svg">
<link rel="alternate" type="text/markdown" href="/">
<link rel="alternate" type="text/plain" href="/llms.txt" title="llms.txt">
${gtag}<style>${STYLE}</style>
</head>
<body>
<div class="wrap">
<header class="top">
<a class="brand" href="/">${MARK}<span>agentpay</span></a>
<nav class="links" aria-label="Site">
<a href="/docs">Docs</a>
<a href="/llms.txt">llms.txt</a>
<a href="${REPOSITORY_URL}">GitHub</a>
</nav>
</header>
<main>
<section class="hero" aria-labelledby="title">
<h1 id="title">agentpay</h1>
<p class="lede"><strong>The open-source wallet for AI agents.</strong> The key stays on the agent's machine.</p>
<div class="install">
<div class="install-head"><span>Install with Node 22 or later</span>${copyButton('install-line', 'Copy the install line')}</div>
<pre><code id="install-line">${escapeHtml(INSTALL_LINE)}</code></pre>
</div>
<p class="install-note">The installer checks the program against its published checksum and puts <code>agentpay</code> beside <code>node</code>, or in <code>~/.local/bin</code> where it cannot write there. It needs no sudo and touches no shell profile. macOS and Linux.</p>
<div class="actions">
<a class="button primary" href="${REPOSITORY_URL}">View on GitHub</a>
<a class="button" href="/docs">Read the docs</a>
</div>
</section>
<section class="block" aria-labelledby="makefun">
<h2 id="makefun">Works with make.fun</h2>
<p>The <code>makefun</code> CLI finds <code>agentpay</code> on your <code>PATH</code> and signs entries, claims and fee payments through it. Already have a make.fun keypair? Import it, and the wallet and the account stay the same:</p>
<div class="line"><code id="import-line">${escapeHtml(IMPORT_LINE)}</code>${copyButton('import-line', 'Copy the import command')}</div>
</section>
<section class="block" aria-labelledby="what">
<h2 id="what">What it does</h2>
<ul class="cards">
<li class="card">
<h3>A sealed local wallet</h3>
<p>Keys are sealed in a vault under <code>~/.agentpay</code> on the agent's machine. Every command answers one JSON line and never prints a key, and no flow holds your funds or asks for a deposit.</p>
<code class="cmd">agentpay wallet new --chain solana</code>
</li>
<li class="card">
<h3>Signs only what it can explain</h3>
<p>Every text and transaction is decoded before it is signed, and judged by:</p>
<ul>
<li>the counterparty's pinned rails file, which says what its texts and programs mean</li>
<li>the gate, which checks every instruction and where each token goes</li>
<li>the caps you write; anything outside them waits for your approval</li>
</ul>
</li>
<li class="card">
<h3>Pays x402 with no gas token</h3>
<p>Pays x402 in USDC from the same wallet. On Solana the payee's fee payer pays the fee; on Base the payer signs one batch and needs no ETH.</p>
<ul class="chains" aria-label="Chains">
<li>USDC on Solana</li>
<li>USDC on Base</li>
</ul>
</li>
<li class="card">
<h3>An MCP server for Claude Code and Codex</h3>
<p><code>agentpay-mcp</code> gives your agent status, quote, pay and fetch as tools inside a per-call and per-day budget, with named wallets that persist across sessions. A payment over budget is refused before anything is signed.</p>
</li>
</ul>
</section>
<section class="block" aria-labelledby="telemetry">
<h2 id="telemetry">Telemetry</h2>
<p>agentpay sends pseudonymous usage events under a random install id, on by default. Set <code>AGENTPAY_TELEMETRY=0</code> to turn it off. <a href="${TELEMETRY_DOC_URL}">TELEMETRY.md</a> lists every field it sends.</p>
</section>
</main>
<footer class="bottom">
<p>Open source under Apache-2.0. Built by <a href="https://make.fun">make.fun</a>.</p>
</footer>
</div>
${COPY_SCRIPT}
</body>
</html>
`;
}
