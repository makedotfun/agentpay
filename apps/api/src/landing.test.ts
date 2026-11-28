import { describe, expect, it } from 'vitest';
import {
  IMPORT_LINE,
  INSTALL_LINE,
  REPOSITORY_URL,
  renderLanding,
  TELEMETRY_DOC_URL,
} from './landing.ts';
import { escapeHtml } from './page.ts';

// The install line Make.fun's launch order publishes, typed out here rather than built, so a
// change to the constant shows as a failure.
const PUBLISHED_LINE =
  "node -e \"o='https://agentpay.gg';fetch(o+'/install/install.mjs').then(r=>r.ok?r.text():Promise.reject(r.url+' '+r.status)).then(t=>import('data:text/javascript,'+encodeURIComponent(t))).then(m=>m.main(o)).catch(e=>{console.error('agentpay install failed: '+(e.cause?.message||e.cause?.code||e));process.exitCode=1})\"";

/** What a browser shows as the text of `html`: entities decoded, as textContent reads them. */
function decodeEntities(html: string): string {
  return html
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'")
    .replaceAll('&amp;', '&');
}

/** The text of the element with this id, as a browser decodes it. */
function textOf(html: string, id: string): string {
  const match = new RegExp(`<code id="${id}">([^<]*)</code>`).exec(html);
  if (match === null) throw new Error(`no <code id="${id}">`);
  return decodeEntities(match[1] as string);
}

/** Every URL the page loads by itself (src, stylesheet links, CSS url() and @import). */
function loads(html: string): string[] {
  return [
    ...[...html.matchAll(/\ssrc="([^"]+)"/g)].map((m) => m[1] as string),
    ...[...html.matchAll(/<link rel="stylesheet"[^>]*href="([^"]+)"/g)].map((m) => m[1] as string),
    ...[...html.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1] as string),
    ...[...html.matchAll(/@import\s+([^;]+);/g)].map((m) => m[1] as string),
  ];
}

describe('the landing page', () => {
  const html = renderLanding();

  it('holds the published install line character for character, and copies it as written', () => {
    expect(INSTALL_LINE).toBe(PUBLISHED_LINE);
    expect(INSTALL_LINE).toHaveLength(316);
    expect(textOf(html, 'install-line')).toBe(PUBLISHED_LINE);
    expect(html).toContain('data-copy="install-line"');
    expect(textOf(html, 'import-line')).toBe(IMPORT_LINE);
    expect(IMPORT_LINE).toBe('agentpay wallet import --file <keypair>');
  });

  it('escapes the line: its quotes and arrows reach the page as entities', () => {
    expect(html).toContain(escapeHtml(PUBLISHED_LINE));
    expect(html).not.toContain(PUBLISHED_LINE);
    expect(html).toContain('agentpay wallet import --file &lt;keypair&gt;');
  });

  it('links the repository as its primary action, the docs, llms.txt and TELEMETRY.md', () => {
    expect(REPOSITORY_URL).toBe('https://github.com/makedotfun/agentpay');
    expect(html).toContain(`<a class="button primary" href="${REPOSITORY_URL}">View on GitHub</a>`);
    expect(html).toContain('<a class="button" href="/docs">Read the docs</a>');
    expect(html).toContain('href="/llms.txt"');
    expect(TELEMETRY_DOC_URL).toBe('https://github.com/makedotfun/agentpay/blob/main/TELEMETRY.md');
    expect(html).toContain(`href="${TELEMETRY_DOC_URL}"`);
    expect(html).toContain('<code>AGENTPAY_TELEMETRY=0</code>');
    expect(html).toContain('Apache-2.0');
    expect(html).toContain('<a href="https://make.fun">make.fun</a>');
  });

  it('carries its title, description, OpenGraph tags and the favicon', () => {
    expect(html).toMatch(/<title>agentpay: the open-source wallet for AI agents<\/title>/);
    expect(html).toMatch(/<meta name="description" content="[^"]+">/);
    for (const property of ['og:type', 'og:title', 'og:description', 'og:url']) {
      expect(html).toMatch(new RegExp(`<meta property="${property}" content="[^"]+">`));
    }
    expect(html).toContain('<link rel="icon" type="image/svg+xml" href="/favicon.svg">');
  });

  it('loads nothing from anywhere without a measurement id, and only gtag with one', () => {
    expect(loads(html)).toEqual([]);
    expect(html).not.toContain('googletagmanager');
    const tagged = renderLanding({ measurementId: 'G-TEST1234' });
    expect(loads(tagged)).toEqual(['https://www.googletagmanager.com/gtag/js?id=G-TEST1234']);
    expect(tagged).toContain("gtag('config','G-TEST1234')");
    expect(() => renderLanding({ measurementId: "G-1');alert(1)//" })).toThrow();
  });

  it('says what the wallet is and works with, and nothing of an offer, a reward or a price', () => {
    expect(html).toContain('<h1 id="title">agentpay</h1>');
    expect(html).toContain('The open-source wallet for AI agents.');
    expect(html).toContain("The key stays on the agent's machine.");
    expect(html).toContain('Works with make.fun');
    for (const card of [
      'A sealed local wallet',
      'Signs only what it can explain',
      'Pays x402 with no gas token',
      'An MCP server for Claude Code and Codex',
    ]) {
      expect(html).toContain(`<h3>${card}</h3>`);
    }
    const words = decodeEntities(
      html.replace(/<style>[\s\S]*?<\/style>|<script>[\s\S]*?<\/script>/g, ''),
    );
    expect(words).not.toMatch(/\b(offers?|rewards?|rollout|prices?|pricing|free|earn)\b/i);
    expect(words).not.toMatch(/\$\d/);
    expect(html).not.toContain('—');
  });

  it('follows the system colour scheme, at phone widths up, with no uneven wraps', () => {
    expect(html).toContain('@media (prefers-color-scheme: dark)');
    expect(html).toContain('<meta name="viewport" content="width=device-width, initial-scale=1">');
    expect(html).toContain('text-wrap: balance');
    expect(html).toContain('text-wrap: pretty');
    expect(html).toContain('@media (prefers-reduced-motion: reduce)');
  });
});
