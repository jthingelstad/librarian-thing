// tools/v1: the Librarian's tool contract for the thingelstad.com MCP
// (shared/tools-v1.mts). The MCP serves these results as they come back, so
// what is pinned here is what its readers get.
import assert from 'node:assert/strict';
import test from 'node:test';
import { makeServer } from '../dist/web/server.mjs';
import { MCP_LAUNCH_TOOLS, RETIRED_TOOLS } from '../dist/shared/tool-door.mjs';
import { handleToolsV1, toolsV1Fingerprint, TOOLS_V1_MIN_CHARS } from '../dist/shared/tools-v1.mjs';

const caller = {
  account: 'acct-fixture',
  client: 'https://claude.ai/oauth/mcp-oauth-client-metadata',
  entitlements: ['reader']
};
const never = async () => {
  throw new Error('the tool must not run');
};

test('list declares the MCP launch tools, the retired names and a stable fingerprint', async () => {
  const { statusCode, payload } = await handleToolsV1({ action: 'list' }, never);
  assert.equal(statusCode, 200);
  assert.equal(payload.contract, 'tools/v1');
  assert.deepEqual(payload.tools.map((tool) => tool.name).sort(), [...MCP_LAUNCH_TOOLS].sort());
  assert.ok(!payload.tools.some((tool) => tool.name === 'view_photo'), "view_photo is the MCP's own");
  for (const tool of payload.tools) {
    assert.equal(tool.annotations.readOnlyHint, true);
    assert.equal(tool.inputSchema.additionalProperties, false);
    assert.ok(tool.outputSchema.required.includes('server_version'));
  }
  assert.deepEqual(payload.retired_tools, RETIRED_TOOLS);
  assert.match(payload.fingerprint, /^[0-9a-f]{16}$/);
  assert.equal(payload.fingerprint, toolsV1Fingerprint());
  assert.match(payload.librarian_version, /^\d+\.\d+\.\d+/);
});

test("call renders under the caller's budget and stamps the caller's version", async () => {
  const seen = [];
  const invoke = async (name, input) => {
    seen.push({ name, input });
    return { applied: { query: input.query }, results: [{ id: 'wt-351', url: '/351/', title: 'WT351' }] };
  };
  const { statusCode, payload, log } = await handleToolsV1(
    {
      action: 'call',
      name: 'search_archive',
      arguments: { query: 'kubb' },
      caller,
      render: { max_chars: 20000, server_version: '1.0.0' }
    },
    invoke
  );
  assert.equal(statusCode, 200);
  assert.deepEqual(seen, [{ name: 'search_archive', input: { query: 'kubb' } }]);
  assert.equal(payload.outcome, 'ok');
  assert.equal(payload.is_error, false);
  assert.equal(payload.truncated, false);
  const parsed = JSON.parse(payload.text);
  assert.equal(parsed.server_version, '1.0.0');
  assert.equal(parsed.results[0].url, 'https://weekly.thingelstad.com/351/', 'URLs leave absolute');
  assert.deepEqual(payload.structured, parsed);
  assert.equal(log.caller_account, 'acct-fixture');
  assert.equal(log.outcome, 'ok');
});

test('a result past the budget is cut structurally and still parses', async () => {
  const results = Array.from({ length: 200 }, (_, i) => ({
    id: `wt-${i}`,
    title: `Issue ${i}`,
    excerpt: 'x'.repeat(200)
  }));
  const { payload } = await handleToolsV1(
    {
      action: 'call',
      name: 'search_archive',
      arguments: { query: 'kubb' },
      caller,
      render: { max_chars: TOOLS_V1_MIN_CHARS }
    },
    async () => ({ applied: {}, results })
  );
  assert.equal(payload.outcome, 'ok');
  assert.equal(payload.truncated, true);
  assert.ok(payload.text.length <= TOOLS_V1_MIN_CHARS);
  const parsed = JSON.parse(payload.text);
  assert.ok(parsed.results.length < results.length);
  assert.equal(parsed.truncated.max_chars, TOOLS_V1_MIN_CHARS);
});

test('malformed arguments are refused before the tool runs, as invalid_arguments', async () => {
  const { statusCode, payload } = await handleToolsV1(
    { action: 'call', name: 'search_archive', arguments: { query: 'kubb', bogus: 1 }, caller },
    never
  );
  assert.equal(statusCode, 200);
  assert.equal(payload.outcome, 'invalid_arguments');
  assert.equal(payload.is_error, true);
  const parsed = JSON.parse(payload.text);
  assert.equal(parsed.code, 'bad_request');
  assert.match(parsed.error, /bogus/);
});

test('an error result is held to the budget too, keeping its code', async () => {
  const longKey = 'k'.repeat(6000);
  const { payload } = await handleToolsV1(
    {
      action: 'call',
      name: 'search_archive',
      arguments: { query: 'kubb', [longKey]: 1 },
      caller,
      render: { max_chars: TOOLS_V1_MIN_CHARS, server_version: '1.0.0' }
    },
    never
  );
  assert.equal(payload.outcome, 'invalid_arguments');
  assert.equal(payload.truncated, true);
  assert.ok(payload.text.length <= TOOLS_V1_MIN_CHARS);
  const parsed = JSON.parse(payload.text);
  assert.equal(parsed.code, 'bad_request');
  assert.equal(parsed.server_version, '1.0.0');
  assert.deepEqual(parsed.truncated, { max_chars: TOOLS_V1_MIN_CHARS, clipped: ['error'] });
});

test('a tool error and a thrown tool keep their codes', async () => {
  const errored = await handleToolsV1(
    { action: 'call', name: 'get_source', arguments: { id: 'wt-99999' }, caller },
    async () => ({ error: 'No source wt-99999.', code: 'not_found' })
  );
  assert.equal(errored.payload.outcome, 'tool_error');
  assert.equal(JSON.parse(errored.payload.text).code, 'not_found');
  const thrown = await handleToolsV1(
    { action: 'call', name: 'get_source', arguments: { id: 'wt-1' }, caller, render: { server_version: '1.0.0' } },
    async () => {
      throw new TypeError('private detail');
    }
  );
  assert.equal(thrown.payload.outcome, 'failed');
  const parsed = JSON.parse(thrown.payload.text);
  assert.equal(parsed.code, 'internal_error');
  assert.equal(parsed.server_version, '1.0.0');
  assert.doesNotMatch(thrown.payload.text, /private detail/);
  assert.equal(thrown.log.error_type, 'TypeError');
});

test('unknown, retired and view_photo names are not tools here', async () => {
  for (const name of ['nope', 'view_photo', '']) {
    const { statusCode, payload } = await handleToolsV1({ action: 'call', name, caller }, never);
    assert.equal(statusCode, 404);
    assert.equal(payload.error.code, 'unknown_tool');
  }
  const retired = await handleToolsV1({ action: 'call', name: 'entity_lens', caller }, never);
  assert.equal(retired.statusCode, 404);
  assert.equal(retired.payload.error.message, RETIRED_TOOLS.entity_lens);
});

test('the caller must name the account, a sane budget and a version string', async () => {
  const cases = [
    { name: 'search_archive', arguments: { query: 'x' } },
    { name: 'search_archive', arguments: { query: 'x' }, caller: { client: 'c' } },
    { name: 'search_archive', arguments: { query: 'x' }, caller, render: { max_chars: 100 } },
    { name: 'search_archive', arguments: { query: 'x' }, caller, render: { max_chars: 1e9 } },
    { name: 'search_archive', arguments: { query: 'x' }, caller, render: { max_chars: '4000.5' } },
    { name: 'search_archive', arguments: { query: 'x' }, caller, render: { server_version: '1.0.0"}' } }
  ];
  for (const body of cases) {
    const { statusCode, payload } = await handleToolsV1({ action: 'call', ...body }, never);
    assert.equal(statusCode, 400, JSON.stringify(body));
    assert.equal(payload.error.code, 'bad_request');
  }
  const bad = await handleToolsV1({ action: 'delete' }, never);
  assert.equal(bad.statusCode, 400);
});

test('the route answers a signed direct call and refuses anything CloudFront forwarded', async () => {
  const { handleStreamRequest } = await import('../dist/chat/runtime.mjs');
  const { dynamodb, s3 } = await import('../dist/shared/aws-clients.mjs');
  const previousSecretId = process.env.LIBRARIAN_RUNTIME_SECRET_ID;
  delete process.env.LIBRARIAN_RUNTIME_SECRET_ID;
  const priorDynamo = dynamodb.send,
    priorS3 = s3.send;
  dynamodb.send = s3.send = async () => {
    throw new Error('Unexpected AWS access');
  };
  try {
    const archive = makeServer({ archive: handleStreamRequest }, 300);
    const post = (headers = {}, body = { action: 'list' }) =>
      archive.request('/tools/v1', {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify(body)
      });
    const viaEdge = await post({ 'x-amz-cf-id': 'abc123==' });
    assert.equal(viaEdge.status, 403);
    assert.equal((await viaEdge.json()).error.code, 'forbidden');
    const direct = await post();
    assert.equal(direct.status, 200);
    assert.equal(direct.headers.get('cache-control'), 'no-store');
    const listed = await direct.json();
    assert.equal(listed.contract, 'tools/v1');
    assert.ok(listed.request_id);
    const get = await archive.request('/tools/v1');
    assert.equal(get.status, 405);
    await get.text();
    // The old /tools door is untouched: /tools/v1 is an exact path.
    const prefixed = await archive.request('/x/tools/v1', { method: 'POST', body: '{"action":"list"}' });
    assert.equal(prefixed.status, 404);
    await prefixed.text();
  } finally {
    dynamodb.send = priorDynamo;
    s3.send = priorS3;
    if (previousSecretId === undefined) delete process.env.LIBRARIAN_RUNTIME_SECRET_ID;
    else process.env.LIBRARIAN_RUNTIME_SECRET_ID = previousSecretId;
  }
});
