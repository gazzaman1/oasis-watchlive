import { createHash, randomUUID } from 'node:crypto';
import { appendFile, readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';
import { isVideoId } from './service-policy.mjs';

export const PAGES = 'https://gazzaman1.github.io/oasis-watchlive/';
export const SITE = 'https://www.oasis.life/watchlive';

export class PublicationError extends Error {
  constructor(reason, message) {
    super(message);
    this.reason = reason;
  }
}

export function iframeSources(html) {
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|template|noscript)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '');
  const frames = markup.matchAll(/<iframe\b((?:[^"'<>]|"[^"]*"|'[^']*')*)>/gi);
  const sources = [];
  for (const [, attrs] of frames) {
    const attributes = attrs.matchAll(/([^\s=/:"'<>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'<>]+)))?/g);
    const fields = [...attributes].map(([, name, double, single, bare]) => [name.toLowerCase(), double ?? single ?? bare]);
    const attrsByName = new Map(fields);
    if (attrsByName.has('srcdoc') || attrsByName.has('hidden') || attrsByName.get('aria-hidden') === 'true' ||
        /(?:display\s*:\s*none|visibility\s*:\s*hidden)/i.test(attrsByName.get('style') ?? '') ||
        ['width', 'height'].some(name => /^0(?:px|%)?$/i.test(attrsByName.get(name) ?? ''))) continue;
    const src = fields.filter(([name]) => name === 'src');
    if (src.length === 1 && src[0][1]) sources.push(src[0][1]);
  }
  return sources;
}

export function embedsPage(html) {
  const sources = iframeSources(html);
  return sources.length === 1 && sources[0] === PAGES;
}

export function playerUrl(id, state) {
  if (!isVideoId(id)) throw new PublicationError('invalid-embed', 'Invalid YouTube video ID');
  return 'https://www.youtube.com/embed/' + id + (state === 'live' ? '?autoplay=1&mute=1' : '');
}

export function describePage(html) {
  const sources = iframeSources(html);
  const match = sources.length === 1 &&
    sources[0]?.match(/^https:\/\/www\.youtube\.com\/embed\/([A-Za-z0-9_-]{11})(\?autoplay=1&mute=1)?$/);
  if (!match) throw new PublicationError('bad-published-embed', 'Pages did not contain exactly one expected YouTube iframe');

  const marker = html.match(/<script id="watchlive-state" type="application\/json">([^<]+)<\/script>/);
  if (!marker) return { id: match[1], date: null, state: null };
  let selection;
  try { selection = JSON.parse(marker[1]); } catch {
    throw new PublicationError('invalid-published-state', 'Published Watch Live state was malformed');
  }
  if (selection?.schema !== 1 || selection.id !== match[1] ||
      !/^\d{4}-\d{2}-\d{2}$/.test(selection.date) ||
      !['upcoming', 'live', 'replay'].includes(selection.state) ||
      sources[0] !== playerUrl(selection.id, selection.state)) {
    throw new PublicationError('invalid-published-state', 'Published Watch Live state did not match the player');
  }
  return { id: selection.id, date: selection.date, state: selection.state };
}

export function fingerprint(html) {
  return createHash('sha256').update(html).digest('hex');
}

export function freshUrl(url, readId) {
  const target = new URL(url);
  target.searchParams.set('watchlive_check', readId);
  return target.href;
}

export async function readHtml(url) {
  try {
    const response = await fetch(url, {
      cache: 'no-store',
      headers: { 'Cache-Control': 'no-cache' },
      signal: AbortSignal.timeout(8000),
    });
    if (!response.ok || (response.url && new URL(response.url).origin !== new URL(url).origin)) {
      throw new Error('Unexpected HTTP response');
    }
    return await response.text();
  } catch {
    throw new PublicationError('public-read-failed', 'Public Watch Live HTML could not be read for ' + new URL(url).hostname);
  }
}

export async function readStablePage(fetchText, readId = randomUUID()) {
  const [stable, fresh] = await Promise.all([fetchText(PAGES), fetchText(freshUrl(PAGES, readId))]);
  if (stable !== fresh) throw new PublicationError('pages-cache-disagreement', 'Stable and cache-busted Pages HTML disagree');
  return stable;
}

export async function assertBaseline({ fetchText, expected, until, now = Date.now() }) {
  if (!Number.isFinite(until) || now >= until) {
    throw new PublicationError('publish-window-expired', 'The release window ended before publishing');
  }
  if (!/^[a-f0-9]{64}$/.test(expected) || fingerprint(await readStablePage(fetchText)) !== expected) {
    throw new PublicationError('published-baseline-changed', 'Pages changed after selection; a fresh build is required');
  }
}

export async function verifyPublished(fetchText, expected, sleep, attempts = 3) {
  const selection = describePage(expected);
  let last;
  for (let n = 0; n < attempts; n++) {
    try {
      const readId = randomUUID();
      const [page, site, freshSite] = await Promise.all([
        readStablePage(fetchText, readId), fetchText(SITE), fetchText(freshUrl(SITE, readId)),
      ]);
      if (page !== expected) throw new PublicationError('stale-pages', 'Pages has not served the expected artifact');
      if (!embedsPage(site) || !embedsPage(freshSite)) {
        throw new PublicationError('wrong-parent-iframe', 'The church page does not show the expected Pages iframe');
      }
      return { selection, publicHtmlVerified: true };
    } catch (error) {
      last = error;
      if (n + 1 < attempts) await sleep(5000 * (n + 1));
    }
  }
  throw new PublicationError(last?.reason ?? 'viewer-verification-failed',
    (last instanceof PublicationError ? last.message : 'The public read failed') + '. The deployment may already be serving.');
}

async function main() {
  const existing = process.argv.includes('--existing');
  const expected = existing ? await readStablePage(readHtml) : await readFile('public/index.html', 'utf8');
  if (existing) {
    const selection = describePage(expected);
    if (selection.id !== process.env.SELECTED_VIDEO_ID || selection.date !== process.env.SELECTED_SERVICE_DATE ||
        selection.state !== process.env.SELECTED_STATE) {
      throw new PublicationError('unchanged-selection-mismatch', 'The public player changed after the no-change build');
    }
  }
  const { selection } = await verifyPublished(readHtml, expected, ms => new Promise(resolve => setTimeout(resolve, ms)));
  console.log(JSON.stringify({
    outcome: 'public-html-verified', published: !existing, playerPlayback: 'unobserved',
    id: selection.id, state: selection.state, serviceDate: selection.date,
    commit: process.env.GITHUB_SHA, run: process.env.GITHUB_RUN_ID,
  }));
  if (process.env.GITHUB_OUTPUT) {
    await appendFile(process.env.GITHUB_OUTPUT, 'public_html_verified=true\n');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    console.error(JSON.stringify({
      outcome: 'public-check-failed',
      reason: error instanceof PublicationError ? error.reason : 'public-check-error',
      message: error instanceof PublicationError ? error.message : 'Unable to check public HTML',
    }));
    process.exitCode = 1;
  });
}
