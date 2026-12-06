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
