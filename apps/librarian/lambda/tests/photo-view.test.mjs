import assert from 'node:assert/strict';
import test from 'node:test';
import { allowedImageUrl, imageUrlRefusal, VIEW_PHOTO_MAX_IMAGES } from '../dist/shared/photo-view.mjs';

test('the image allowlist admits archive hosts and nothing else', () => {
  assert.ok(allowedImageUrl('https://files.thingelstad.com/weekly-thing/349/cover.jpg'));
  assert.ok(allowedImageUrl('https://www.thingelstad.com/uploads/2026/x.jpg'));
  assert.ok(allowedImageUrl('https://thingelstad.com/x.png'));
  assert.ok(allowedImageUrl('https://cdn.uploads.micro.blog/12/x.jpg'));
  assert.ok(allowedImageUrl('https://assets.buttondown.email/images/x.png'));
  // The rest of the internet is not an image proxy.
  assert.equal(allowedImageUrl('https://evil.example.com/x.jpg'), null);
  assert.equal(allowedImageUrl('https://thingelstad.com.evil.example/x.jpg'), null);
  // Fetched over https only: a thingelstad.com photo recorded as http is
  // read over https; any other http host is refused, and says why.
  assert.equal(allowedImageUrl('http://files.thingelstad.com/x.jpg'), 'https://files.thingelstad.com/x.jpg');
  assert.equal(allowedImageUrl('http://assets.buttondown.email/x.png'), null);
  assert.equal(imageUrlRefusal('http://assets.buttondown.email/x.png'), 'not served over https');
  assert.equal(imageUrlRefusal('https://pbs.twimg.com/x.jpg'), 'not an archive image host');
  assert.equal(imageUrlRefusal('http://files.thingelstad.com/x.jpg'), null);
  assert.equal(allowedImageUrl('data:image/png;base64,AAAA'), null);
  assert.equal(allowedImageUrl(''), null);
  assert.equal(allowedImageUrl(undefined), null);
});

test('the per-call image cap is small on purpose', () => {
  assert.equal(VIEW_PHOTO_MAX_IMAGES, 3);
});

test('image type is judged by magic bytes, never by headers', async () => {
  const { sniffImageMime } = await import('../dist/shared/photo-view.mjs');
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 0, 0, 0, 0, 0, 0, 0])), 'image/jpeg');
  assert.equal(sniffImageMime(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0])), 'image/png');
  assert.equal(sniffImageMime(Buffer.from('GIF89a______')), 'image/gif');
  assert.equal(sniffImageMime(Buffer.from('RIFF____WEBP')), 'image/webp');
  assert.equal(sniffImageMime(Buffer.from('<html><body>')), null);
  assert.equal(sniffImageMime(Buffer.from([0xff, 0xd8])), null); // too short to judge
});

test('the resize proxy URL is built from the original, fit-resize form', async () => {
  const { resizeProxyUrl, RESIZE_WIDTH } = await import('../dist/shared/photo-view.mjs');
  assert.equal(
    resizeProxyUrl('https://www.thingelstad.com/uploads/2021/x.jpg'),
    `https://micro.blog/photos/${RESIZE_WIDTH}/https://www.thingelstad.com/uploads/2021/x.jpg`
  );
});

test('image media type maps sniffed mime types', async () => {
  const { imageMediaType } = await import('../dist/shared/photo-view.mjs');
  assert.equal(imageMediaType('image/jpeg'), 'image/jpeg');
  assert.equal(imageMediaType('image/png'), 'image/png');
  assert.equal(imageMediaType('image/webp'), 'image/webp');
  assert.equal(imageMediaType('image/gif'), 'image/gif');
  assert.equal(imageMediaType('image/heic'), 'image/jpeg');
});

test('view_photo is published for the chat loop but stays off the tool-door and web launch lists', async () => {
  const { toolSpecs } = await import('../dist/shared/archive-tools.mjs');
  const names = toolSpecs().map((spec) => spec.toolSpec?.name);
  assert.ok(names.includes('view_photo'));
  const { MCP_LAUNCH_TOOLS, WEB_TOOLS } = await import('../dist/shared/tool-door.mjs');
  // The chat loop calls it; tools/v1's launch list and the WebMCP page-tool
  // subset never include it (mcp.thingelstad.com runs its own view_photo).
  assert.ok(!MCP_LAUNCH_TOOLS.includes('view_photo'));
  assert.ok(!WEB_TOOLS.includes('view_photo'));
});

test('the view_photo declaration derives from the published spec - no drift', async () => {
  const { mcpToolDeclarations } = await import('../dist/shared/tool-door.mjs');
  const decl = mcpToolDeclarations(['view_photo'])[0];
  assert.equal(decl.name, 'view_photo');
  assert.equal(decl.title, 'View archive photos');
  assert.ok(decl.description.includes('media_search'));
  assert.ok(decl.inputSchema.properties.image_urls);
});

// Stands in for fetch, recording each call, so no test touches the network.
async function withFetch(handler, run) {
  const saved = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (url, init) => {
    calls.push({ url: String(url), redirect: init?.redirect });
    return handler(String(url), calls.length);
  };
  try {
    return await run(calls);
  } finally {
    globalThis.fetch = saved;
  }
}

const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0, 0, 0x10, 0x4a, 0x46, 0x49, 0x46, 0, 1];
function jpeg(bytes) {
  const data = Buffer.alloc(bytes, 7);
  Buffer.from(JPEG_HEAD).copy(data);
  return data;
}

// A body that hands out `total` bytes in chunks and counts what was pulled.
function countedBody(total, chunk = 64 * 1024) {
  const state = { pulled: 0, cancelled: false };
  const stream = new ReadableStream(
    {
      pull(controller) {
        if (state.pulled >= total) return controller.close();
        const size = Math.min(chunk, total - state.pulled);
        const data = state.pulled === 0 ? jpeg(size) : new Uint8Array(size);
        state.pulled += size;
        controller.enqueue(data);
      },
      cancel() {
        state.cancelled = true;
      }
    },
    { highWaterMark: 0 }
  );
  return { stream, state };
}

const PHOTO = 'https://www.thingelstad.com/uploads/2026/x.jpg';

test('view_photo refuses a redirect off the archive image hosts before following it', async () => {
  const { fetchPhotos } = await import('../dist/shared/photo-view.mjs');
  await withFetch(
    () => new Response(null, { status: 302, headers: { location: 'https://example.com/elsewhere.jpg' } }),
    async (calls) => {
      const result = await fetchPhotos([PHOTO]);
      assert.deepEqual(result.photos, []);
      assert.deepEqual(result.refused, [{ url: PHOTO, reason: 'redirected off the archive image hosts' }]);
      assert.deepEqual(calls, [{ url: PHOTO, redirect: 'manual' }], 'the off-list address is never requested');
    }
  );
  // The same for a redirect to plain http, an address inside the network, or no location at all.
  for (const location of ['http://example.com/x.jpg', 'http://169.254.169.254/latest/meta-data/', '']) {
    await withFetch(
      () => new Response(null, { status: 301, headers: location ? { location } : {} }),
      async (calls) => {
        const result = await fetchPhotos([PHOTO]);
        assert.equal(result.refused[0]?.reason, 'redirected off the archive image hosts', location);
        assert.equal(calls.length, 1, location);
      }
    );
  }
});

test('view_photo follows a redirect that stays on the archive image hosts', async () => {
  const { fetchPhotos } = await import('../dist/shared/photo-view.mjs');
  const moved = 'https://cdn.uploads.micro.blog/12/x.jpg';
  await withFetch(
    (url) =>
      url === PHOTO
        ? new Response(null, { status: 302, headers: { location: moved } })
        : new Response(jpeg(2000), { status: 200 }),
    async (calls) => {
      const result = await fetchPhotos([PHOTO]);
      assert.deepEqual(result.refused, []);
      assert.equal(result.photos[0].bytes, 2000);
      assert.equal(result.photos[0].url, PHOTO);
      assert.deepEqual(
        calls.map((call) => call.url),
        [PHOTO, moved]
      );
    }
  );
  // A relative location stays on the host; a loop stops.
  await withFetch(
    () => new Response(null, { status: 302, headers: { location: '/uploads/2026/again.jpg' } }),
    async (calls) => {
      const result = await fetchPhotos([PHOTO]);
      assert.equal(result.refused[0].reason, 'redirected too many times');
      assert.equal(calls.length, 4);
      assert.equal(calls[1].url, 'https://www.thingelstad.com/uploads/2026/again.jpg');
    }
  );
});

test('view_photo stops reading a body at its size cap', async () => {
  const { fetchPhotos, readBodyCapped, VIEW_PHOTO_MAX_IMAGE_BYTES } = await import('../dist/shared/photo-view.mjs');
  // 50 MB with no content-length (a stream): read to the cap and no further.
  const huge = countedBody(50_000_000);
  await withFetch(
    (url) => (url === PHOTO ? new Response(huge.stream, { status: 200 }) : new Response(null, { status: 404 })),
    async (calls) => {
      const result = await fetchPhotos([PHOTO]);
      assert.equal(result.refused[0].reason, 'too large for inline viewing \u2014 link to it instead');
      assert.ok(huge.state.cancelled, 'the rest of the body is cancelled');
      assert.ok(
        huge.state.pulled <= VIEW_PHOTO_MAX_IMAGE_BYTES + 2 * 64 * 1024,
        `pulled ${huge.state.pulled} bytes of 50 MB`
      );
      // The oversized original still gets its one try at viewing size.
      assert.match(calls[1].url, /^https:\/\/micro\.blog\/photos\/1024\//);
    }
  );
  // A declared length over the cap: only enough to judge the type is read.
  const declared = countedBody(3_400_000, 1024);
  await withFetch(
    (url) =>
      url === PHOTO
        ? new Response(declared.stream, { status: 200, headers: { 'content-length': '3400000' } })
        : new Response(jpeg(300_000), { status: 200 }),
    async () => {
      const result = await fetchPhotos([PHOTO]);
      assert.equal(result.photos[0].bytes, 300_000, 'the resized copy is shown');
      assert.ok(declared.state.pulled <= 8 * 1024, `pulled ${declared.state.pulled} bytes`);
    }
  );
  // An oversized answer from the resize proxy is capped too.
  const proxy = countedBody(50_000_000);
  await withFetch(
    (url) =>
      url === PHOTO
        ? new Response(jpeg(10), { status: 200, headers: { 'content-length': '2000000' } })
        : new Response(proxy.stream, { status: 200 }),
    async () => {
      const result = await fetchPhotos([PHOTO]);
      assert.equal(result.refused.length, 1);
      assert.ok(proxy.state.pulled <= VIEW_PHOTO_MAX_IMAGE_BYTES + 2 * 64 * 1024);
    }
  );
  // The helper: a body at the cap is complete, one byte over is not.
  const exact = await readBodyCapped(new Response(Buffer.alloc(100)), 100);
  assert.deepEqual([exact.buffer.length, exact.complete], [100, true]);
  const over = await readBodyCapped(new Response(Buffer.alloc(101)), 100);
  assert.deepEqual([over.buffer.length, over.complete], [100, false]);
  const empty = await readBodyCapped(new Response(null), 100);
  assert.deepEqual([empty.buffer.length, empty.complete], [0, true]);
});

test('view_photo still shows an ordinary photo and names what it will not', async () => {
  const { fetchPhotos } = await import('../dist/shared/photo-view.mjs');
  await withFetch(
    (url) =>
      url.endsWith('page.jpg')
        ? new Response('<html><body>not a photo</body></html>', { status: 200 })
        : url.endsWith('gone.jpg')
          ? new Response(null, { status: 404 })
          : new Response(jpeg(5000), { status: 200, headers: { 'content-length': '5000' } }),
    async () => {
      const result = await fetchPhotos([
        PHOTO,
        'https://www.thingelstad.com/uploads/2026/page.jpg',
        'https://www.thingelstad.com/uploads/2026/gone.jpg'
      ]);
      assert.equal(result.photos.length, 1);
      assert.equal(result.photos[0].mimeType, 'image/jpeg');
      assert.equal(Buffer.from(result.photos[0].dataBase64, 'base64').length, 5000);
      assert.deepEqual(
        result.refused.map((entry) => entry.reason),
        ['not an image (by content, not just headers)', 'fetch failed (404)']
      );
    }
  );
});
