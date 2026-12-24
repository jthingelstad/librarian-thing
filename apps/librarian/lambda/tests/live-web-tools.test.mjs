import assert from 'node:assert/strict';
import test from 'node:test';
import { ARCHIVE_TOOLS, availableToolSpecs } from '../dist/shared/archive-tools.mjs';

const fetchPage = ARCHIVE_TOOLS.fetch_page;

test('fetch_page rejects unsafe urls without touching the network', async () => {
  for (const url of [
    'http://www.thingelstad.com/post.html', // not https
    'https://192.168.1.10/admin',
    'https://localhost/x',
    'https://internal.corp/x',
    'https://user:pass@example.com/x',
    'https://example.com:8443/x',
    'not a url',
    ''
  ]) {
    const result = await fetchPage({ url });
    assert.ok(result.error, `expected rejection for ${url}`);
  }
});

// Stands in for fetch, counting calls, so no test touches the network.
async function withFetch(responses, run) {
  const saved = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url) => {
    calls.push(String(url));
    return responses.shift();
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = saved;
  }
}

test("fetch_page reads only Jamie's own sites (Jamie, 2026-10-07)", async () => {
  for (const url of [
    'https://example.com/article',
    'https://escape.thingelstad.com/', // Jamie's, but not his writing
    'https://micro.blog/thingles',
    'https://thingelstad.com.evil.example/x',
    'https://evilthingelstad.com/x'
  ]) {
    await withFetch([], async (calls) => {
      const result = await fetchPage({ url });
      assert.match(String(result.error), /only Jamie\u2019s own sites/, url);
      assert.equal(calls.length, 0, `${url} must be refused before any request`);
    });
  }
});

test("fetch_page refuses a redirect off Jamie's sites before following it", async () => {
  const redirect = new Response(null, { status: 302, headers: { location: 'https://example.com/elsewhere' } });
  await withFetch([redirect], async (calls) => {
    const result = await fetchPage({ url: 'https://www.thingelstad.com/2026/10/07/new-post.html' });
    assert.match(String(result.error), /redirected off Jamie/);
    assert.deepEqual(calls, ['https://www.thingelstad.com/2026/10/07/new-post.html']);
  });
});

test("fetch_page reads a fresh post on Jamie's blog", async () => {
  const page = new Response('<html><head><title>New post</title></head><body><p>Fresh words.</p></body></html>', {
    status: 200,
    headers: { 'content-type': 'text/html; charset=utf-8' }
  });
  await withFetch([page], async () => {
    const result = await fetchPage({ url: 'https://www.thingelstad.com/2026/10/07/new-post.html' });
    assert.equal(result.error, undefined);
    assert.equal(result.first_party, true);
    assert.equal(result.source.source_kind, 'live_page');
    assert.equal(result.source.subject, 'New post');
    assert.match(result.source.text, /Fresh words\./);
  });
});

test('fetch_page drops a script whose end tag carries a space or an attribute', async () => {
  const page = new Response(
    '<html><head><title>T</title><style>p { color: red }</style ></head><body>' +
      '<script>var hidden = 1;</script ><p>One.</p>' +
      '<SCRIPT>var shouting = 2;</SCRIPT foo="bar"><p>Two.</p>' +
      '<script>var plain = 3;</script><p>Three.</p>' +
      '<script>const t = "</script-template>"; const hidden = "not page text";</script\n><p>Four.</p>' +
      // A no-break space is not HTML whitespace, so this is no end tag either.
      '<script>const u = "</script\u00a0>"; const hidden = "nor this";</script/><p>Five.</p></body></html>',
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
  );
  await withFetch([page], async () => {
    const { source } = await fetchPage({ url: 'https://www.thingelstad.com/2026/12/24/scripts.html' });
    assert.equal(source.text, 'T One.' + '\n' + 'Two.' + '\n' + 'Three.' + '\n' + 'Four.' + '\n' + 'Five.');
  });
});

test('fetch_page decodes each entity once: an escaped entity stays text', async () => {
  const page = new Response(
    '<html><body><p>Write &amp;lt;b&amp;gt; for bold, &amp;amp; for an ampersand.</p>' +
      '<p>Tom &amp; Jerry &lt;3 &quot;cheese&quot; &#39;n&#39; crackers&nbsp;too.</p></body></html>',
    { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
  );
  await withFetch([page], async () => {
    const { source } = await fetchPage({ url: 'https://www.thingelstad.com/2026/12/24/entities.html' });
    assert.equal(
      source.text,
      'Write &lt;b&gt; for bold, &amp; for an ampersand.' + '\n' + 'Tom & Jerry <3 "cheese" \'n\' crackers too.'
    );
  });
});

test('the chat binds fetch_page and no web search tool', () => {
  const names = availableToolSpecs().map((spec) => spec.toolSpec?.name);
  assert.ok(names.includes('fetch_page'));
  assert.ok(!names.includes('web_search'));
});

test('fetch_page stops reading a page at its byte cap', async () => {
  let pulled = 0;
  let cancelled = false;
  const head = new TextEncoder().encode('<html><head><title>Long page</title></head><body><p>First words.</p>');
  const body = new ReadableStream(
    {
      pull(controller) {
        // 5 MB in all, so a reader with no cap still finishes (and fails).
        if (pulled > 5_000_000) return controller.close();
        const chunk = pulled === 0 ? head : new TextEncoder().encode('<p>more words</p>'.repeat(4000));
        pulled += chunk.byteLength;
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      }
    },
    { highWaterMark: 0 }
  );
  const page = new Response(body, { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } });
  await withFetch([page], async () => {
    const result = await fetchPage({ url: 'https://www.thingelstad.com/2026/10/07/long-post.html' });
    assert.equal(result.error, undefined);
    assert.equal(result.source.subject, 'Long page');
    assert.match(result.source.text, /First words\./);
    assert.ok(cancelled, 'the rest of the body is cancelled, not read');
    assert.ok(pulled <= 600000 + 2 * 68000, `pulled ${pulled} bytes`);
  });
});
