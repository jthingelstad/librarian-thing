import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MCP_ENDPOINT,
  MCP_HOME,
  MCP_MOVED_ERROR_CODE,
  librarianHomePage,
  retiredMcpResponse
} from '../dist/auth/mcp-moved.mjs';

// The Librarian's own MCP retired on 2026-12-06. Its old addresses say where
// it went and never redirect: a redirect would carry an old bearer token or
// OAuth request to a server the client never registered with.

const event = (method, { accept, body, contentType = 'application/json' } = {}) => ({
  method,
  headers: { ...(accept ? { accept } : {}), ...(body ? { 'content-type': contentType } : {}) },
  body: body || ''
});

function noRedirect(response) {
  assert.ok(response.statusCode < 300 || response.statusCode >= 400, `status ${response.statusCode}`);
  assert.equal(response.headers.location, undefined);
  assert.equal(response.headers['www-authenticate'], undefined);
}

test('a browser asking for /mcp gets a short page pointing at the new home', () => {
  const response = retiredMcpResponse(event('GET', { accept: 'text/html,application/xhtml+xml' }), 'GET', '/mcp');
  assert.equal(response.statusCode, 410);
  assert.match(response.headers['content-type'], /text\/html/);
  assert.match(response.body, /has moved/);
  assert.ok(response.body.includes(`href="${MCP_HOME}"`));
  assert.ok(response.body.includes(MCP_ENDPOINT));
  assert.doesNotMatch(response.body, /<script/);
  noRedirect(response);
});

test('an MCP initialize to /mcp gets a JSON-RPC error naming the new address', () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 7, method: 'initialize', params: {} });
  const response = retiredMcpResponse(
    event('POST', { accept: 'application/json, text/event-stream', body }),
    'POST',
    '/mcp'
  );
  assert.equal(response.statusCode, 410);
  assert.match(response.headers['content-type'], /application\/json/);
  const rpc = JSON.parse(response.body);
  assert.equal(rpc.jsonrpc, '2.0');
  assert.equal(rpc.id, 7);
  assert.equal(rpc.error.code, MCP_MOVED_ERROR_CODE);
  assert.ok(rpc.error.message.includes(MCP_ENDPOINT));
  assert.deepEqual(rpc.error.data, { moved_to: MCP_ENDPOINT });
  noRedirect(response);
});

test('a string id is echoed; a notification, a batch or a broken body gets id null', () => {
  const answer = (body) =>
    JSON.parse(retiredMcpResponse(event('POST', { body }), 'POST', '/mcp').body);
  assert.equal(answer(JSON.stringify({ jsonrpc: '2.0', id: 'abc', method: 'tools/list' })).id, 'abc');
  assert.equal(answer(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })).id, null);
  assert.equal(answer(JSON.stringify([{ jsonrpc: '2.0', id: 1, method: 'ping' }])).id, null);
  assert.equal(answer('not json').id, null);
  const encoded = retiredMcpResponse(
    { ...event('POST', { body: Buffer.from('{"jsonrpc":"2.0","id":3}').toString('base64') }), isBase64Encoded: true },
    'POST',
    '/mcp'
  );
  assert.equal(JSON.parse(encoded.body).id, 3);
});

test("an MCP client's GET for the event stream gets the JSON error, not the page", () => {
  const response = retiredMcpResponse(event('GET', { accept: 'text/event-stream' }), 'GET', '/mcp');
  assert.equal(response.statusCode, 410);
  assert.match(response.headers['content-type'], /application\/json/);
  assert.equal(JSON.parse(response.body).error.data.moved_to, MCP_ENDPOINT);
});

test('the old OAuth endpoints fail plainly: 410 for authorize and register, invalid_grant for token', () => {
  const authorize = retiredMcpResponse(event('GET', { accept: 'text/html' }), 'GET', '/authorize');
  assert.equal(authorize.statusCode, 410);
  assert.match(authorize.headers['content-type'], /text\/html/);
  noRedirect(authorize);
  const authorizePost = retiredMcpResponse(
    event('POST', { body: 'email=a%40b.c', contentType: 'application/x-www-form-urlencoded' }),
    'POST',
    '/authorize'
  );
  assert.equal(authorizePost.statusCode, 410);
  assert.equal(JSON.parse(authorizePost.body).error, 'gone');
  noRedirect(authorizePost);
  const register = retiredMcpResponse(event('POST', { body: '{"redirect_uris":["https://x"]}' }), 'POST', '/register');
  assert.equal(register.statusCode, 410);
  assert.equal(JSON.parse(register.body).error, 'gone');
  noRedirect(register);
  const token = retiredMcpResponse(
    event('POST', { body: 'grant_type=refresh_token&refresh_token=x', contentType: 'application/x-www-form-urlencoded' }),
    'POST',
    '/token'
  );
  assert.equal(token.statusCode, 400);
  const refused = JSON.parse(token.body);
  assert.equal(refused.error, 'invalid_grant');
  assert.ok(refused.error_description.includes(MCP_ENDPOINT));
  noRedirect(token);
});

test('any other path is not the retired MCP', () => {
  for (const path of ['/', '/auth', '/health', '/mcp/x', '/.well-known/oauth-authorization-server', '/tools']) {
    assert.equal(retiredMcpResponse(event('GET'), 'GET', path), null, path);
  }
});

test('the bare domain points at the MCP and Thingy, and is cacheable', () => {
  const response = librarianHomePage();
  assert.equal(response.statusCode, 200);
  assert.equal(response.headers['cache-control'], 'public, max-age=3600');
  assert.ok(response.body.includes(`href="${MCP_HOME}"`));
  assert.ok(response.body.includes('href="https://thingy.thingelstad.com/"'));
  assert.doesNotMatch(response.body, /librarian\.thingelstad\.com\/mcp/);
});
