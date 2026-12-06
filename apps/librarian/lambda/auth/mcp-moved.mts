// The Librarian's own MCP retired on 2026-12-06 (phase 4 of
// docs/PLAN-2026-12-06-mcp-thingelstad-com.md). The thingelstad.com MCP lives
// at mcp.thingelstad.com now, with its own sign-in and accounts, and calls the
// Librarian's tools over tools/v1.
//
// What is left here answers the old addresses honestly and never redirects:
// a redirect would carry a client's bearer token or OAuth request to another
// server it never registered with, and the new MCP has its own sign-in.
//
// - /mcp: 410 Gone. A browser gets a short page pointing at the new home; an
//   MCP client gets a JSON-RPC error naming the new address. No
//   WWW-Authenticate, so no client starts a sign-in here.
// - /authorize and /register: 410 Gone, the same short page or a JSON error.
// - /token: 400 invalid_grant (RFC 6749 section 5.2). A client refreshing an
//   old connection learns the grant is over and stops, where a 410 could be
//   retried as an outage.
// - The OAuth and MCP discovery documents under /.well-known are not served:
//   a plain 404, which tells a client there is no sign-in here.
// - / is a pointer to the MCP's home and to Thingy.
import { htmlResponse, jsonResponse } from '../shared/http.mjs';
import type { LibrarianHttpEvent, LibrarianHttpResponse } from '../shared/http.mjs';

export const MCP_HOME = 'https://mcp.thingelstad.com/';
export const MCP_ENDPOINT = 'https://mcp.thingelstad.com/mcp';
export const THINGY_HOME = 'https://thingy.thingelstad.com/';

const MOVED_MESSAGE = `The thingelstad.com MCP moved to ${MCP_ENDPOINT}. Connect your AI client there (${MCP_HOME}); this address no longer serves the MCP.`;

// JSON-RPC's implementation-defined server error range (-32000 to -32099).
export const MCP_MOVED_ERROR_CODE = -32000;

const RETIRED_OAUTH_PATHS = new Set(['/authorize', '/register', '/token']);

function page(title: string, body: string) {
  return [
    '<!doctype html><html lang="en"><head><meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${title}</title>`,
    '<meta name="robots" content="noindex">',
    '<style>:root{color-scheme:light dark;--bg:#f6f8f5;--text:#17211f;--accent:#14776f}',
    '@media (prefers-color-scheme:dark){:root{--bg:#101716;--text:#eaf0ed;--accent:#65c8bc}}',
    'body{background:var(--bg);color:var(--text);font-family:-apple-system,BlinkMacSystemFont,sans-serif;',
    'max-width:34rem;margin:0 auto;padding:3rem 1.25rem;line-height:1.5}a{color:var(--accent)}</style>',
    '</head><body>',
    body,
    '</body></html>'
  ].join('');
}

function movedPage() {
  return page(
    'The thingelstad.com MCP has moved',
    [
      '<h1>The thingelstad.com MCP has moved</h1>',
      `<p>It lives at <a href="${MCP_HOME}">mcp.thingelstad.com</a> now. `,
      `Connect your AI client to <code>${MCP_ENDPOINT}</code>; `,
      'a connection made to this address no longer works and needs to be made again there.</p>',
      `<p>Thingy, the archive's own chat, is at <a href="${THINGY_HOME}">thingy.thingelstad.com</a>.</p>`
    ].join('')
  );
}

/** The bare domain: what the Librarian is, and where to go instead. */
export function librarianHomePage(): LibrarianHttpResponse {
  return htmlResponse(
    200,
    page(
      'The Librarian',
      [
        '<h1>The Librarian</h1>',
        '<p>librarian.thingelstad.com is the archive API behind ',
        `<a href="${THINGY_HOME}">Thingy</a>, the chat about Jamie Thingelstad’s writing. `,
        'There is nothing to read here.</p>',
        '<p>To use Jamie’s archive from your own AI client, connect to the thingelstad.com MCP at ',
        `<a href="${MCP_HOME}">mcp.thingelstad.com</a>.</p>`
      ].join('')
    ),
    { 'cache-control': 'public, max-age=3600' }
  );
}

function wantsHtml(event: LibrarianHttpEvent, method: string) {
  if (method !== 'GET' && method !== 'HEAD') return false;
  const accept = String(Object.entries(event.headers || {}).find(([key]) => key.toLowerCase() === 'accept')?.[1] || '');
  // A browser asks for text/html; an MCP client's GET (the SSE stream)
  // asks for text/event-stream and gets the JSON answer.
  return accept.includes('text/html') || !accept.includes('text/event-stream');
}

function rpcId(event: LibrarianHttpEvent) {
  try {
    const raw = event.isBase64Encoded ? Buffer.from(event.body || '', 'base64').toString('utf8') : event.body || '';
    const message = JSON.parse(raw) as unknown;
    if (message && typeof message === 'object' && !Array.isArray(message)) {
      const id = (message as { id?: unknown }).id;
      if (typeof id === 'string' || typeof id === 'number') return id;
    }
  } catch {
    // Not JSON: the error still names the new address.
  }
  return null;
}

/** The answer for an address the retired MCP used, or null for any other path. */
export function retiredMcpResponse(
  event: LibrarianHttpEvent,
  method: string,
  path: string
): LibrarianHttpResponse | null {
  if (path === '/mcp') {
    if (wantsHtml(event, method)) return htmlResponse(410, movedPage());
    return jsonResponse(
      410,
      {
        jsonrpc: '2.0',
        id: rpcId(event),
        error: { code: MCP_MOVED_ERROR_CODE, message: MOVED_MESSAGE, data: { moved_to: MCP_ENDPOINT } }
      },
      event
    );
  }
  if (!RETIRED_OAUTH_PATHS.has(path)) return null;
  if (path === '/token') {
    return jsonResponse(400, { error: 'invalid_grant', error_description: MOVED_MESSAGE }, event);
  }
  if (method === 'GET' && wantsHtml(event, method)) return htmlResponse(410, movedPage());
  return jsonResponse(410, { error: 'gone', error_description: MOVED_MESSAGE }, event);
}
