/**
 * view_photo: fetch archive photos so the MCP surface can return them as
 * image content blocks — the photo renders inline in the client AND the
 * calling model gets vision over it, instead of a URL it can only talk
 * about. (Clients deliberately never hot-link image URLs out of text; an
 * image block in the tool result is the sanctioned path.)
 *
 * Hosts are allowlisted to the archive's real photo homes — the same set
 * the Thingy web app renders inline (markdown-config.ts) — because the
 * URL argument is caller-controlled and this Lambda must not become an
 * open image proxy.
 *
 * No server-side resize (sharp is a platform binary this Lambda doesn't
 * carry): most archive photos are already CDN-rehosted at 1200px and a
 * few hundred KB. A per-call byte budget keeps the tool result inside
 * transport and vision-cost sanity; an oversized original is refused by
 * name with its URL still usable as a link. Resizing is the upgrade path
 * if refusals turn out to be common.
 */

export const VIEW_PHOTO_MAX_IMAGES = 3;
export const VIEW_PHOTO_MAX_IMAGE_BYTES = 1_000_000;
export const VIEW_PHOTO_BYTE_BUDGET = 1_500_000;

// Parity with the web app's inline-image allowlist (thingy web,
// markdown-config.ts). thingelstad.com and subdomains, plus the external
// hosts the archive's photos actually live on.
const IMAGE_HOSTS = new Set([
  'cdn.uploads.micro.blog',
  'assets.buttondown.email',
  'buttondown-attachments.s3.us-west-2.amazonaws.com'
]);

/**
 * Type is judged by magic bytes, not the content-type header:
 * www.thingelstad.com serves some year-folders with no content-type at all
 * (found live 2026-09-05), and the bytes are the only witness that cannot
 * be misconfigured.
 */
export function sniffImageMime(buffer: Buffer): string | null {
  if (buffer.length < 12) return null;
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.subarray(0, 6).toString('latin1') === 'GIF87a' || buffer.subarray(0, 6).toString('latin1') === 'GIF89a')
    return 'image/gif';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP')
    return 'image/webp';
  return null;
}

/**
 * Micro.blog's public fit-resize proxy. Blog originals run multi-MB
 * (2.4MB was the first live refusal); the proxy serves the same photo at
 * a width that fits the byte budget. The proxied URL is constructed here
 * from an already-allowlisted original — never from caller input — so it
 * adds no proxy-abuse surface.
 */
export const RESIZE_WIDTH = 1024;

export function resizeProxyUrl(originalUrl: string): string {
  return `https://micro.blog/photos/${RESIZE_WIDTH}/${originalUrl}`;
}

function archiveHost(host: string) {
  return host === 'thingelstad.com' || host.endsWith('.thingelstad.com') || IMAGE_HOSTS.has(host);
}

// The https URL view_photo fetches for value, or null. A thingelstad.com
// photo recorded as http:// is read over https (the hosts serve both; six
// WT297-300 charts were refused as "not an archive image host").
export function allowedImageUrl(value: unknown): string | null {
  if (typeof value !== 'string' || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    const host = url.hostname.toLowerCase();
    if (url.protocol === 'http:' && (host === 'thingelstad.com' || host.endsWith('.thingelstad.com'))) {
      url.protocol = 'https:';
    }
    if (url.protocol === 'https:' && archiveHost(host)) return url.href;
  } catch {
    /* not a URL */
  }
  return null;
}

// Why view_photo will not show value, in the words a caller can act on.
export function imageUrlRefusal(value: unknown): string | null {
  if (allowedImageUrl(value)) return null;
  try {
    const url = new URL(String(value || '').trim());
    if (url.protocol !== 'https:' && archiveHost(url.hostname.toLowerCase())) return 'not served over https';
  } catch {
    return 'not a URL';
  }
  return 'not an archive image host';
}

/** Anthropic image-block media type for a sniffed mime type. */
export function imageMediaType(mimeType: string): 'image/jpeg' | 'image/png' | 'image/gif' | 'image/webp' {
  const subtype = mimeType.split('/')[1];
  return subtype === 'png' || subtype === 'gif' || subtype === 'webp' ? `image/${subtype}` : 'image/jpeg';
}

export interface FetchedPhoto {
  url: string;
  mimeType: string;
  dataBase64: string;
  bytes: number;
}

export interface RefusedPhoto {
  url: string;
  reason: string;
}

export interface PhotoViewResult {
  photos: FetchedPhoto[];
  refused: RefusedPhoto[];
}

/**
 * At most maxBytes of a response body. `complete` is false when the body
 * held more: the rest is cancelled, never buffered, so a large file on an
 * allowed host costs this function its cap and no more.
 */
export async function readBodyCapped(
  res: Response,
  maxBytes: number
): Promise<{ buffer: Buffer<ArrayBuffer>; complete: boolean }> {
  const reader = res.body?.getReader();
  const chunks: Buffer[] = [];
  let total = 0;
  if (!reader) return { buffer: Buffer.concat(chunks, total), complete: true };
  for (;;) {
    const { done, value } = await reader.read();
    if (done) return { buffer: Buffer.concat(chunks, total), complete: true };
    const room = maxBytes - total;
    if (value.byteLength > room) {
      if (room > 0) chunks.push(Buffer.from(value.subarray(0, room)));
      total += Math.max(room, 0);
      await reader.cancel().catch(() => {});
      return { buffer: Buffer.concat(chunks, total), complete: false };
    }
    chunks.push(Buffer.from(value));
    total += value.byteLength;
  }
}

const MAX_REDIRECT_HOPS = 3;
// Enough of a file to judge its type when its length already rules it out.
const SNIFF_BYTES = 4096;

/**
 * Fetch an allowlisted image, checking every redirect hop against the same
 * allowlist before the next request is made (as fetch_page does). With
 * redirect: 'follow' an allowed host that redirected elsewhere was fetched
 * wherever it pointed. Returns the response, or the reason it was refused.
 */
async function fetchAllowedImage(start: string, timeoutMs: number): Promise<Response | string> {
  const signal = AbortSignal.timeout(timeoutMs);
  let target = start;
  for (let hop = 0; ; hop += 1) {
    const res = await fetch(target, { signal, redirect: 'manual' });
    if (res.status < 300 || res.status >= 400) return res;
    await res.body?.cancel().catch(() => {});
    if (hop >= MAX_REDIRECT_HOPS) return 'redirected too many times';
    const location = res.headers.get('location') || '';
    let next: string | null = null;
    try {
      // No location is no place to go: an empty one would resolve to here.
      if (location) next = allowedImageUrl(new URL(location, target).href);
    } catch {
      /* not a usable location */
    }
    if (!next) return 'redirected off the archive image hosts';
    target = next;
  }
}

function declaredLength(res: Response): number {
  const value = Number(res.headers.get('content-length'));
  return Number.isFinite(value) && value > 0 ? value : 0;
}

// The proxy's address is built here from an allowlisted original, never
// from caller input, so its own redirects are followed; its body is capped.
async function fetchResized(originalUrl: string): Promise<{ buffer: Buffer<ArrayBuffer>; mimeType: string } | null> {
  try {
    const res = await fetch(resizeProxyUrl(originalUrl), { signal: AbortSignal.timeout(15_000), redirect: 'follow' });
    if (!res.ok) return null;
    if (declaredLength(res) > VIEW_PHOTO_MAX_IMAGE_BYTES) {
      await res.body?.cancel().catch(() => {});
      return null;
    }
    const { buffer, complete } = await readBodyCapped(res, VIEW_PHOTO_MAX_IMAGE_BYTES);
    if (!complete) return null;
    const mimeType = sniffImageMime(buffer);
    return mimeType ? { buffer, mimeType } : null;
  } catch {
    return null;
  }
}

export async function fetchPhotos(urls: unknown): Promise<PhotoViewResult> {
  const list = (Array.isArray(urls) ? urls : []).map((u) => String(u ?? '').trim()).filter(Boolean);
  const photos: FetchedPhoto[] = [];
  const refused: RefusedPhoto[] = [];
  let budget = VIEW_PHOTO_BYTE_BUDGET;

  for (const [index, raw] of list.entries()) {
    if (index >= VIEW_PHOTO_MAX_IMAGES) {
      refused.push({ url: raw, reason: `over the ${VIEW_PHOTO_MAX_IMAGES}-image limit for one call` });
      continue;
    }
    const url = allowedImageUrl(raw);
    if (!url) {
      refused.push({ url: raw, reason: imageUrlRefusal(raw) || 'not an archive image host' });
      continue;
    }
    try {
      const res = await fetchAllowedImage(url, 10_000);
      if (typeof res === 'string') {
        refused.push({ url, reason: res });
        continue;
      }
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        refused.push({ url, reason: `fetch failed (${res.status})` });
        continue;
      }
      // Never more than the cap in memory: a file whose length already
      // rules it out gives only its first bytes, to judge its type.
      const oversized = declaredLength(res) > VIEW_PHOTO_MAX_IMAGE_BYTES;
      const read = await readBodyCapped(res, oversized ? SNIFF_BYTES : VIEW_PHOTO_MAX_IMAGE_BYTES);
      let buffer = read.buffer;
      let mimeType = sniffImageMime(buffer);
      if (!mimeType) {
        refused.push({ url, reason: 'not an image (by content, not just headers)' });
        continue;
      }
      if (oversized || !read.complete || buffer.length > budget) {
        // An oversized original gets one more chance at viewing size.
        const resized = await fetchResized(url);
        if (!resized || resized.buffer.length > VIEW_PHOTO_MAX_IMAGE_BYTES || resized.buffer.length > budget) {
          refused.push({ url, reason: 'too large for inline viewing — link to it instead' });
          continue;
        }
        buffer = resized.buffer;
        mimeType = resized.mimeType;
      }
      budget -= buffer.length;
      photos.push({ url, mimeType, dataBase64: buffer.toString('base64'), bytes: buffer.length });
    } catch {
      refused.push({ url, reason: 'fetch failed' });
    }
  }

  return { photos, refused };
}
