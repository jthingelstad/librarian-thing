// A saved link by the address of the page Jamie saved (MCP 2.13.0): get_source
// and source_neighborhood take the saved page's own URL and answer with the
// link Linking Things' links_get would (Jamie, 2026-12-05, before retiring
// that separate MCP server).
//
// links_get matches the URL exactly as saved first, then by its normalised
// form, and of several saved links that normalise alike it takes the oldest
// (its links are ordered by saved time, then id). The normalised form is
// Linking Things' join rule (links.thingelstad.xyz docs/DATA.md, "URL
// normalisation"), written here from that rule:
//
//   1. Lower-case the host; drop a leading www.
//   2. Drop the scheme.
//   3. Percent-decode the path; drop trailing slashes (an empty path is /).
//   4. Drop query parameters named utm_*, ref, source, mc_cid, mc_eid,
//      fbclid, gclid (exact, case-sensitive); keep the rest in order.
//   5. Drop the fragment.
//
// The rule follows Python's urlsplit and unquote (its reference is a Python
// function), not the WHATWG URL parser, which would rewrite dot segments,
// IDN hosts and escapes. Each link passage of the links corpus already
// carries link_url, the address as saved, so this needs no corpus rebuild.
import type { Corpus } from './retrieval.mjs';

const SCHEME = /^[a-z][a-z0-9+.-]*$/i;
const TRACKING = new Set(['ref', 'source', 'mc_cid', 'mc_eid', 'fbclid', 'gclid']);

function isTracking(name: string) {
  return name.startsWith('utm_') || TRACKING.has(name);
}

// urlsplit's pieces, without the scheme; throws where urlsplit raises.
function splitUrl(input: string) {
  // eslint-disable-next-line no-control-regex
  let rest = input.replace(/^[\x00-\x20]+/, '').replace(/[\t\r\n]/g, '');
  const colon = rest.indexOf(':');
  if (colon > 0 && SCHEME.test(rest.slice(0, colon))) rest = rest.slice(colon + 1);
  let netloc = '';
  if (rest.startsWith('//')) {
    const after = rest.slice(2);
    const end = after.search(/[/?#]/);
    netloc = end === -1 ? after : after.slice(0, end);
    rest = end === -1 ? '' : after.slice(end);
    const opens = netloc.includes('[');
    if (opens !== netloc.includes(']')) throw new Error('Invalid IPv6 URL');
    if (opens && !/^v|:/i.test(netloc.split('[')[1].split(']')[0])) throw new Error('Invalid bracketed host');
    // urlsplit refuses a host that NFKC folds into URL punctuation.
    // eslint-disable-next-line no-control-regex
    if (!/^[\x00-\x7f]*$/.test(netloc)) {
      const bare = netloc.replace(/[@:#?]/g, '');
      const folded = bare.normalize('NFKC');
      if (bare !== folded && /[/?#@:]/.test(folded)) throw new Error('Invalid characters under NFKC normalization');
    }
  }
  const hash = rest.indexOf('#');
  if (hash !== -1) rest = rest.slice(0, hash);
  const mark = rest.indexOf('?');
  return { netloc, path: mark === -1 ? rest : rest.slice(0, mark), query: mark === -1 ? '' : rest.slice(mark + 1) };
}

// Python's unquote: the %XX escapes in each ASCII run become bytes, read as
// UTF-8 with U+FFFD for a bad sequence; an invalid escape stays as typed.
const UTF8 = new TextDecoder('utf-8');
function unquote(text: string) {
  if (!text.includes('%')) return text;
  // eslint-disable-next-line no-control-regex
  return text.replace(/[\x00-\x7f]+/g, (run) => {
    const bytes: number[] = [];
    for (let at = 0; at < run.length; at += 1) {
      if (run[at] === '%' && /^[0-9a-f]{2}$/i.test(run.slice(at + 1, at + 3))) {
        bytes.push(parseInt(run.slice(at + 1, at + 3), 16));
        at += 2;
      } else bytes.push(run.charCodeAt(at));
    }
    return UTF8.decode(new Uint8Array(bytes));
  });
}

export function normalizeSavedUrl(url: string) {
  const text = String(url).trim();
  let parts;
  try {
    parts = splitUrl(text);
  } catch {
    // Not parseable (an unclosed IPv6 bracket): it joins only to itself.
    return text;
  }
  let host = parts.netloc.toLowerCase();
  if (host.startsWith('www.')) host = host.slice(4);
  const path = unquote(parts.path).replace(/\/+$/, '') || '/';
  const kept = parts.query.split('&').filter((param) => param && !isTracking(param.split('=')[0]));
  return host + path + (kept.length ? `?${kept.join('&')}` : '');
}

interface SavedUrlIndex {
  exact: Map<string, string>;
  normal: Map<string, string>;
}

const INDEX = new WeakMap<Corpus, SavedUrlIndex>();

function savedUrlIndex(corpus: Corpus) {
  let index = INDEX.get(corpus);
  if (index) return index;
  const rows = ((corpus.chunks || []) as Array<Record<string, unknown>>)
    .filter((chunk) => chunk.link_id && chunk.link_url)
    .map((chunk) => ({
      id: String(chunk.link_id),
      url: String(chunk.link_url),
      saved: String(chunk.published || chunk.publish_date || '')
    }))
    // Linking Things' order: saved time, then id, compared as text.
    .sort((a, b) => (a.saved < b.saved ? -1 : a.saved > b.saved ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  index = { exact: new Map(), normal: new Map() };
  for (const row of rows) {
    if (!index.exact.has(row.url)) index.exact.set(row.url, row.id);
    const normal = normalizeSavedUrl(row.url);
    if (!index.normal.has(normal)) index.normal.set(normal, row.id);
  }
  INDEX.set(corpus, index);
  return index;
}

// The saved link a page address names, as links_get finds it: the address
// exactly as saved, else its normalised form. exact says which matched.
export function savedLinkForUrl(corpus: Corpus, url: string): { id: string; exact: boolean } | null {
  const index = savedUrlIndex(corpus);
  const exact = index.exact.get(url);
  if (exact) return { id: exact, exact: true };
  const normal = index.normal.get(normalizeSavedUrl(url));
  return normal ? { id: normal, exact: false } : null;
}
