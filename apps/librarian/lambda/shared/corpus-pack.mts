import { gunzipSync } from 'node:zlib';

// A corpus packed for a fast cold start (pipeline/deploy/pack_corpora.py):
// 8 bytes of magic, a little-endian uint32 header length, a JSON header, the
// gzipped corpus JSON without its vectors, then every chunk's vector in chunk
// order as little-endian float32. Reading the vectors as decimal text took
// most of a cold container's 17 to 23 seconds (2026-12-24).
const MAGIC = 'WTPACK01';
const FLOAT_BYTES = Float32Array.BYTES_PER_ELEMENT;

interface PackHeader {
  source_version_id: string;
  chunks: number;
  dimensions: number;
  json_bytes: number;
}

/** Where the pack of a corpus lives, or undefined for a key that has none. */
export function packKey(corpusKey: string): string | undefined {
  const name = /^artifacts\/([^/]+)\.json$/.exec(corpusKey)?.[1];
  return name && `artifacts/packs/${name}.pack`;
}

/** A downloaded pack in one buffer of its stated length, so the bytes are
 * never held twice. */
export async function packBytes(body: AsyncIterable<Uint8Array>, length: number): Promise<Buffer> {
  const bytes = Buffer.alloc(length);
  let at = 0;
  for await (const part of body) {
    if (at + part.length > length) throw new Error('Pack is longer than stated');
    bytes.set(part, at);
    at += part.length;
  }
  if (at !== length) throw new Error('Pack is shorter than stated');
  return bytes;
}

/** The corpus a pack holds, its vectors as views over one buffer. Throws
 * unless the pack is whole and was made from `sourceVersionId`. */
export function readCorpusPack(bytes: Buffer, sourceVersionId: string): { chunks: Record<string, unknown>[] } {
  if (bytes.length < 12 || bytes.toString('latin1', 0, 8) !== MAGIC) throw new Error('Not a corpus pack');
  const headerEnd = 12 + bytes.readUInt32LE(8);
  const header = JSON.parse(bytes.toString('utf8', 12, headerEnd)) as PackHeader;
  if (header.source_version_id !== sourceVersionId) throw new Error('Pack is of another corpus version');
  const jsonEnd = headerEnd + header.json_bytes;
  const { chunks, dimensions } = header;
  if (!(dimensions > 0) || bytes.length !== jsonEnd + chunks * dimensions * FLOAT_BYTES) {
    throw new Error('Pack length does not match its header');
  }
  const corpus = JSON.parse(gunzipSync(bytes.subarray(headerEnd, jsonEnd)).toString('utf8'));
  if (corpus?.chunks?.length !== chunks) throw new Error('Pack chunk count does not match its header');
  // In place when the vectors start on a float boundary, as the writer pads
  // them to; copied otherwise.
  const raw = bytes.subarray(jsonEnd);
  const held = raw.byteOffset % FLOAT_BYTES ? new Uint8Array(raw) : raw;
  const vectors = new Float32Array(held.buffer, held.byteOffset, chunks * dimensions);
  for (let index = 0; index < chunks; index += 1) {
    corpus.chunks[index].embedding = vectors.subarray(index * dimensions, (index + 1) * dimensions);
  }
  return corpus;
}
