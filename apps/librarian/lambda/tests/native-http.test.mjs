import assert from 'node:assert/strict';
import test from 'node:test';
import { makeServer } from '../dist/web/server.mjs';
import { clientSourceIp } from '../dist/shared/http.mjs';
import { sessionCookie } from '../dist/shared/web-session.mjs';
test('native request-local records preserve cookies, raw OAuth query and bearer identity', async () => {
  const seen = [];
  const app = makeServer(
    {
      auth: async (req) => {
        seen.push(req);
        await new Promise((resolve) => setTimeout(resolve, req.headers.authorization === 'Bearer one' ? 15 : 1));
        return {
          statusCode: 200,
          headers: { 'content-type': 'application/json' },
          cookies: ['__Host-thingy_session=fixture; Secure; HttpOnly; Path=/'],
          body: JSON.stringify({ bearer: req.headers.authorization })
        };
      }
    },
    35
  );
  const responses = await Promise.all(
    ['one', 'two'].map((id) =>
      app.request('/authorize?scope=archive%3Aread+offline_access&x=%2B&x=two', {
        headers: { authorization: 'Bearer ' + id, cookie: 'other=1; __Host-thingy_session=fixture' }
      })
    )
  );
  assert.deepEqual(await Promise.all(responses.map((res) => res.json())), [
    { bearer: 'Bearer one' },
    { bearer: 'Bearer two' }
  ]);
  assert.ok(seen.every((req) => req.rawQueryString.includes('x=%2B&x=two')));
  assert.ok(seen.every((req) => req.cookies.includes('__Host-thingy_session=fixture')));
  assert.equal(sessionCookie(seen[0]), 'fixture');
  assert.equal(responses[0].headers.get('cache-control'), 'no-store');
  assert.equal(responses[0].headers.get('strict-transport-security'), 'max-age=31536000');
  assert.match(responses[0].headers.get('set-cookie'), /Secure; HttpOnly/);
});
test('native archive starts a real incremental SSE response', async () => {
  let finish;
  const app = makeServer(
    {
      archive: async (_req, stream) => {
        stream.start(200, { 'content-type': 'text/event-stream' });
        stream.write('event: meta\ndata: {}\n\n');
        await new Promise((resolve) => {
          finish = resolve;
        });
        stream.end('event: done\ndata: {}\n\n');
      }
    },
    300
  );
  const res = await app.request('/chat', { method: 'POST', body: '{}' });
  const reader = res.body.getReader();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: meta/);
  finish();
  assert.match(new TextDecoder().decode((await reader.read()).value), /event: done/);
  await reader.cancel();
});
test('native client identity uses trusted viewer address, not the final proxy hop', () => {
  assert.equal(
    clientSourceIp({
      native: true,
      headers: { 'cloudfront-viewer-address': '203.0.113.1:443', 'x-forwarded-for': '198.51.100.9, 192.0.2.1' }
    }),
    '203.0.113.1'
  );
  assert.equal(
    clientSourceIp({ native: true, headers: { 'cloudfront-viewer-address': '[2001:db8::1]:443' } }),
    '2001:db8::1'
  );
  assert.equal(clientSourceIp({ native: true, headers: { 'x-forwarded-for': '198.51.100.9' } }), '');
});
test('native errors and refusals cannot be cached', async () => {
  const app = makeServer(
    {
      auth: async () => {
        throw new Error('private detail');
      }
    },
    35
  );
  const res = await app.request('/auth', { method: 'POST', body: '{}' });
  assert.equal(res.status, 503);
  assert.equal(res.headers.get('cache-control'), 'no-store');
  assert.doesNotMatch(await res.text(), /private detail/);
});

test('SSE keeps approved cross-origin bearer clients working', async () => {
  const prior = process.env.ALLOWED_ORIGIN;
  process.env.ALLOWED_ORIGIN = 'http://localhost:8080';
  try {
    const app = makeServer(
      {
        archive: async (_request, stream) => {
          stream.start(200, { 'content-type': 'text/event-stream' });
          stream.end('event: done\ndata: {}\n\n');
        }
      },
      300
    );
    const response = await app.request('/chat', {
      method: 'POST',
      headers: { origin: 'http://localhost:8080' },
      body: '{}'
    });
    assert.equal(response.headers.get('access-control-allow-origin'), 'http://localhost:8080');
    await response.text();
  } finally {
    if (prior === undefined) delete process.env.ALLOWED_ORIGIN;
    else process.env.ALLOWED_ORIGIN = prior;
  }
});
test('reader disconnect cancels request-local work', async () => {
  let signal;
  const app = makeServer(
    {
      archive: async (_request, stream) => {
        signal = stream.signal;
        stream.start(200, { 'content-type': 'text/event-stream' });
        stream.write('data: {}\n\n');
      }
    },
    300
  );
  const response = await app.request('/chat', { method: 'POST', body: '{}' });
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(signal.aborted, true);
});

test('actual native route layers retain contract refusals and answer the retired /mcp without AWS calls', async () => {
  const { handleAuthRequest } = await import('../dist/auth/handler.mjs');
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
    const auth = makeServer({ auth: handleAuthRequest }, 35);
    const archive = makeServer({ archive: handleStreamRequest }, 300);
    process.env.LIBRARIAN_SOURCE_REVISION = 'build-fixture';
    process.env.LIBRARIAN_CORPUS_VERSIONS = '{"artifacts/corpus.json":"v-fixture"}';
    try {
      const health = await archive.request('/health');
      assert.equal(health.status, 200);
      const body = await health.json();
      assert.equal(body.ok, true);
      // Both doors say what they were built from (a reader compares it with the corpus objects).
      assert.equal(body.source_revision, 'build-fixture');
      assert.deepEqual(body.corpus_versions, { 'artifacts/corpus.json': 'v-fixture' });
      assert.equal(body.keyword_index, undefined, 'only the release probe opens the keyword index');
      // The release probe's question: here no index is configured, so the
      // probe says so and the candidate would not be promoted.
      const probed = await (await archive.request('/health?probe=keyword')).json();
      assert.equal(probed.ok, true);
      assert.deepEqual(probed.keyword_index, { ok: false, engine: 'tf-idf', reason: 'unconfigured' });
      const authHealth = await auth.request('/health');
      assert.equal((await authHealth.json()).source_revision, 'build-fixture');
    } finally {
      delete process.env.LIBRARIAN_SOURCE_REVISION;
      delete process.env.LIBRARIAN_CORPUS_VERSIONS;
    }
    // The retired MCP's OAuth metadata is gone: a plain 404.
    const metadata = await auth.request('/.well-known/oauth-authorization-server');
    assert.equal(metadata.status, 404);
    await metadata.text();
    for (const app of [auth, archive]) {
      const refused = await app.request('/health', { headers: { 'x-librarian-contract-version': '999.0.0' } });
      assert.equal(refused.status, 409);
      assert.equal(refused.headers.get('cache-control'), 'no-store');
      await refused.text();
    }
    // librarian.thingelstad.com/mcp falls to the auth door now: 410 with a
    // JSON-RPC error naming the new address, no sign-in challenge.
    const mcp = await auth.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer old-token' },
      body: '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{}}'
    });
    assert.equal(mcp.status, 410);
    assert.equal(mcp.headers.get('www-authenticate'), null);
    const rpc = await mcp.json();
    assert.equal(rpc.id, 1);
    assert.equal(rpc.error.data.moved_to, 'https://mcp.thingelstad.com/mcp');
    // The archive door no longer serves /mcp at all.
    const archiveMcp = await archive.request('/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(archiveMcp.status, 404);
    await archiveMcp.text();
  } finally {
    dynamodb.send = priorDynamo;
    s3.send = priorS3;
    if (previousSecretId === undefined) delete process.env.LIBRARIAN_RUNTIME_SECRET_ID;
    else process.env.LIBRARIAN_RUNTIME_SECRET_ID = previousSecretId;
  }
});

// 2026-10-16 audit: the server forced no-store over every route's own
// cache-control. A route's explicit value now stands, but only on a response
// nothing per-reader went into.
test('native responses keep a route cache-control only when nothing per-reader is involved', async () => {
  const app = makeServer(
    {
      auth: async (req) => ({
        statusCode: 200,
        headers: { 'content-type': 'text/plain', 'cache-control': 'public, max-age=3600' },
        cookies: req.path === '/sets-cookie' ? ['thingy_email=x; Secure; HttpOnly; Path=/authorize'] : [],
        body: 'ok'
      })
    },
    35
  );
  const plain = await app.request('/');
  assert.equal(plain.headers.get('cache-control'), 'public, max-age=3600');
  assert.equal((await app.request('/', { method: 'HEAD' })).headers.get('cache-control'), 'public, max-age=3600');
  for (const [path, init] of [
    ['/', { headers: { authorization: 'Bearer reader' } }],
    ['/', { headers: { cookie: '__Host-thingy_session=fixture' } }],
    ['/', { headers: { origin: 'https://thingy.thingelstad.com' } }],
    ['/?client_id=abc', {}],
    ['/', { method: 'POST', body: '{}' }],
    ['/sets-cookie', {}]
  ]) {
    const res = await app.request(path, init);
    assert.equal(
      res.headers.get('cache-control'),
      'no-store',
      `${init.method || 'GET'} ${path} ${JSON.stringify(init)}`
    );
    await res.text();
  }
  const silent = makeServer({ auth: async () => ({ statusCode: 200, headers: {}, body: '{}' }) }, 35);
  assert.equal((await silent.request('/')).headers.get('cache-control'), 'no-store');
  const streaming = makeServer(
    {
      archive: async (_req, stream) => {
        stream.start(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform' });
        stream.end('event: done\ndata: {}\n\n');
      }
    },
    300
  );
  const sse = await streaming.request('/chat', { method: 'POST', body: '{}' });
  assert.equal(sse.headers.get('cache-control'), 'no-store');
  await sse.text();
});

test('actual auth routes: no OAuth metadata, and cacheable public pages', async () => {
  const { handleAuthRequest } = await import('../dist/auth/handler.mjs');
  const { dynamodb, s3 } = await import('../dist/shared/aws-clients.mjs');
  const previousSecretId = process.env.LIBRARIAN_RUNTIME_SECRET_ID;
  delete process.env.LIBRARIAN_RUNTIME_SECRET_ID;
  const priorDynamo = dynamodb.send,
    priorS3 = s3.send;
  dynamodb.send = s3.send = async () => {
    throw new Error('Unexpected AWS access');
  };
  try {
    const auth = makeServer({ auth: handleAuthRequest }, 35);
    // The retired MCP's discovery documents are not served (2026-12-06).
    for (const path of [
      '/.well-known/oauth-authorization-server',
      '/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/mcp',
      '/mcp/.well-known/oauth-protected-resource',
      '/.well-known/oauth-protected-resource/chat'
    ]) {
      const res = await auth.request(path);
      assert.equal(res.status, 404, path);
      assert.equal(res.headers.get('cache-control'), 'no-store');
      await res.text();
    }
    const root = await auth.request('/');
    assert.equal(root.status, 200);
    assert.equal(root.headers.get('cache-control'), 'public, max-age=3600');
    const home = await root.text();
    assert.match(home, /href="https:\/\/mcp\.thingelstad\.com\/"/);
    assert.match(home, /href="https:\/\/thingy\.thingelstad\.com\/"/);
    const favicon = await auth.request('/favicon.ico');
    assert.equal(favicon.status, 302);
    assert.equal(favicon.headers.get('cache-control'), 'public, max-age=86400');
    // The same public page asked for with a bearer or a session cookie is not cacheable.
    for (const headers of [{ authorization: 'Bearer reader' }, { cookie: '__Host-thingy_session=fixture' }]) {
      const res = await auth.request('/', { headers });
      assert.equal(res.headers.get('cache-control'), 'no-store');
      await res.text();
    }
    const health = await auth.request('/health');
    assert.equal(health.headers.get('cache-control'), 'no-store');
    await health.text();
  } finally {
    dynamodb.send = priorDynamo;
    s3.send = priorS3;
    if (previousSecretId === undefined) delete process.env.LIBRARIAN_RUNTIME_SECRET_ID;
    else process.env.LIBRARIAN_RUNTIME_SECRET_ID = previousSecretId;
  }
});

test('the native request record makes via_edge true for CloudFront traffic', async () => {
  const { forwardingShape } = await import('../dist/shared/http.mjs');
  let shape;
  const app = makeServer(
    {
      auth: async (req) => {
        shape = forwardingShape(req);
        return { statusCode: 204, headers: {}, body: '' };
      }
    },
    35
  );
  await app.request('/health', { headers: { 'cloudfront-viewer-address': '203.0.113.7:51234' } });
  assert.equal(shape.via_edge, true);
  await app.request('/health');
  assert.equal(shape.via_edge, false);
});

test('a reader who leaves aborts with reader_closed; the server limit and the route ending its stream do not (#85)', async () => {
  const { readerClosedStream, READER_CLOSED, RESPONSE_ENDED, SERVER_TIMEOUT } =
    await import('../dist/shared/stream-cancel.mjs');
  let readerSignal;
  const app = makeServer(
    {
      archive: async (_request, stream) => {
        readerSignal = stream.signal;
        stream.start(200, { 'content-type': 'text/event-stream' });
        stream.write('data: {}\n\n');
      }
    },
    300
  );
  const response = await app.request('/chat', { method: 'POST', body: '{}' });
  const reader = response.body.getReader();
  await reader.read();
  await reader.cancel();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(readerSignal.reason, READER_CLOSED);
  assert.equal(readerClosedStream(readerSignal), true);

  let timedSignal;
  const slow = makeServer(
    {
      archive: async (_request, stream) => {
        timedSignal = stream.signal;
        stream.start(200, { 'content-type': 'text/event-stream' });
        stream.write('data: {}\n\n');
      }
    },
    0.05
  );
  const timed = await slow.request('/chat', { method: 'POST', body: '{}' });
  const timedReader = timed.body.getReader();
  await timedReader.read();
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(timedSignal.reason, SERVER_TIMEOUT);
  assert.equal(readerClosedStream(timedSignal), false, 'the server time limit is a fault, never the reader leaving');
  await timedReader.cancel().catch(() => {});

  // The route ending the stream itself (its own 180s deadline calls
  // stream.end()) closes it once the reader has read it: not the reader's.
  let endedSignal;
  const ending = makeServer(
    {
      archive: async (_request, stream) => {
        endedSignal = stream.signal;
        stream.start(200, { 'content-type': 'text/event-stream' });
        stream.write('event: error\ndata: {}\n\n');
        stream.end();
      }
    },
    300
  );
  const ended = await ending.request('/chat', { method: 'POST', body: '{}' });
  await ended.text();
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(endedSignal.reason, RESPONSE_ENDED);
  assert.equal(readerClosedStream(endedSignal), false, 'the route ending its own stream is never the reader leaving');

  assert.equal(readerClosedStream(undefined), false);
  assert.equal(readerClosedStream(new AbortController().signal), false, 'a live stream was not cancelled');
  const bare = new AbortController();
  bare.abort();
  assert.equal(readerClosedStream(bare.signal), false, 'only a named reader_closed counts');
});

test('a deadline that lands during a model call is the deadline, never a failed request', async () => {
  const { readerClosedStream, resultUnlessDeadline, RESPONSE_ENDED } = await import('../dist/shared/stream-cancel.mjs');
  // A model call in flight: it settles only when its signal aborts, and then
  // it throws, as the SDK does.
  const modelCall = (signal) =>
    new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('Request was aborted.')), { once: true });
    });

  // The chat route's shape on the real server: its deadline timer ends the
  // stream, the stream's close aborts the signal, the model call throws.
  let outcome;
  const settled = new Promise((resolve) => {
    outcome = resolve;
  });
  const app = makeServer(
    {
      archive: async (_request, stream) => {
        stream.start(200, { 'content-type': 'text/event-stream' });
        stream.write('event: status\ndata: {}\n\n');
        let deadlineExceeded = false;
        const deadlineTimer = setTimeout(() => {
          deadlineExceeded = true;
          stream.write('event: error\ndata: {}\n\n');
          stream.end();
        }, 20);
        try {
          const result = await resultUnlessDeadline(modelCall(stream.signal), () => deadlineExceeded);
          outcome({ result, deadlineExceeded, reason: stream.signal.reason, signal: stream.signal });
        } catch (error) {
          outcome({ error });
        } finally {
          clearTimeout(deadlineTimer);
          if (!stream.writableEnded) stream.end();
        }
      }
    },
    300
  );
  const response = await app.request('/chat', { method: 'POST', body: '{}' });
  await response.text();
  const seen = await settled;
  assert.equal(seen.error, undefined, 'the aborted model call does not reach the failure path');
  assert.equal(seen.result, undefined);
  assert.equal(seen.deadlineExceeded, true);
  assert.equal(seen.reason, RESPONSE_ENDED);
  assert.equal(readerClosedStream(seen.signal), false);

  // Before the deadline, a failure is a failure and a result is a result.
  const failure = new Error('overloaded');
  await assert.rejects(
    resultUnlessDeadline(Promise.reject(failure), () => false),
    (error) => error === failure
  );
  assert.equal(await resultUnlessDeadline(Promise.resolve('answer'), () => false), 'answer');
  // An answer that arrived is kept even when the deadline has just passed:
  // the route decides what to do with it.
  assert.equal(await resultUnlessDeadline(Promise.resolve('answer'), () => true), 'answer');
});

test('both chat routes run the agent through the deadline check', async () => {
  // The routes cannot run here without the model, the corpora and the
  // table, so the wiring is pinned by source: a streamAgentAnswer call that
  // is not wrapped would log a deadline as request_failed again.
  const { readFile } = await import('node:fs/promises');
  const source = await readFile(new URL('../chat/runtime.mts', import.meta.url), 'utf8');
  const calls = source.match(/streamAgentAnswer\(question, history, stream,/g) || [];
  const wrapped = source.match(/resultUnlessDeadline\(\s*streamAgentAnswer\(question, history, stream,/g) || [];
  assert.equal(calls.length, 2);
  assert.equal(wrapped.length, 2);
  assert.match(source, /stop_reason: 'app_deadline_exceeded'/);
});
