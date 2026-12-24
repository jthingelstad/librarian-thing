import assert from 'node:assert/strict';
import { beforeEach, test } from 'node:test';
import { gzipSync } from 'node:zlib';
import { s3 } from '../dist/shared/aws-clients.mjs';
import { packKey, readCorpusPack } from '../dist/shared/corpus-pack.mjs';

const ROWS = [
  { id: 'a', text: 'Jamie’s 🦉 archive', embedding: [0.5, -0.25] },
  { id: 'b', text: 'two', embedding: [1, 0] }
];
function pack({ version = 'v1', rows = ROWS, header = {}, magic = 'WTPACK01' } = {}) {
  const text = gzipSync(JSON.stringify({ chunks: rows.map(({ embedding: _, ...row }) => row) }));
  const head = Buffer.from(
    JSON.stringify({
      source_version_id: version,
      chunks: rows.length,
      dimensions: 2,
      json_bytes: text.length,
      ...header
    })
  );
  const size = Buffer.alloc(4);
  size.writeUInt32LE(head.length);
  const vectors = Buffer.from(new Float32Array(rows.flatMap((row) => row.embedding)).buffer);
  return Buffer.concat([Buffer.from(magic), size, head, text, vectors]);
}
const plain = (corpus) => corpus.chunks.map((row) => ({ ...row, embedding: Array.from(row.embedding) }));

test('a pack reads back as the corpus, at any alignment', () => {
  for (let shift = 0; shift < 4; shift += 1) {
    const bytes = Buffer.concat([Buffer.alloc(shift), pack()]).subarray(shift);
    const corpus = readCorpusPack(bytes, 'v1');
    assert.ok(corpus.chunks[0].embedding instanceof Float32Array);
    assert.deepEqual(plain(corpus), ROWS);
  }
});
test('a pack that is old, cut short, miscounted or not a pack is refused', () => {
  assert.throws(() => readCorpusPack(pack(), 'v2'), /another corpus version/);
  assert.throws(() => readCorpusPack(pack().subarray(0, -1), 'v1'), /length/);
  assert.throws(() => readCorpusPack(pack({ header: { chunks: 1, dimensions: 4 } }), 'v1'), /chunk count/);
  assert.throws(() => readCorpusPack(pack({ magic: 'NOTAPACK' }), 'v1'), /Not a corpus pack/);
  assert.throws(() => readCorpusPack(Buffer.alloc(3), 'v1'), /Not a corpus pack/);
});
test('only the corpora under artifacts/ have packs', () => {
  assert.equal(packKey('artifacts/blog_corpus.json'), 'artifacts/packs/blog_corpus.pack');
  assert.equal(packKey('librarian/corpus.json'), undefined);
  assert.equal(packKey('artifacts/keyword_index.db'), undefined);
});

// The loader, through a fake bucket: a fresh module for each case.
let objects;
let read;
let fresh = 0;
beforeEach(() => {
  read = [];
  process.env.CORPUS_BUCKET = 'bucket-fixture';
  process.env.CORPUS_KEY = 'artifacts/corpus.json';
  for (const key of ['BLOG', 'PODCAST', 'REFERENCE', 'LINKS']) delete process.env[`${key}_CORPUS_KEY`];
  s3.send = async (command) => {
    const { Key } = command.input;
    const object = objects[Key];
    if (command.constructor.name === 'HeadObjectCommand') return { VersionId: object?.version };
    read.push(Key);
    if (!object) throw Object.assign(new Error('no such key'), { name: 'NoSuchKey' });
    return {
      ContentLength: object.length ?? object.body.length,
      Body: (async function* () {
        for (let at = 0; at < object.body.length; at += 7) yield object.body.subarray(at, at + 7);
      })()
    };
  };
});
const load = async () => (await import(`../dist/shared/retrieval.mjs?pack=${(fresh += 1)}`)).loadCorpus('weekly_thing');
const JSON_KEY = 'artifacts/corpus.json';
const PACK_KEY = 'artifacts/packs/corpus.pack';
const live = { version: 'v1', body: gzipSync(JSON.stringify({ chunks: ROWS })) };

test('a current pack is read and the corpus JSON is not', async () => {
  objects = { [JSON_KEY]: live, [PACK_KEY]: { body: pack() } };
  assert.deepEqual(plain(await load()), ROWS);
  assert.deepEqual(read, [PACK_KEY]);
});
for (const [name, held] of [
  ['missing', {}],
  ['made from an older corpus', { [PACK_KEY]: { body: pack({ version: 'v0' }) } }],
  ['cut short', { [PACK_KEY]: { body: pack().subarray(0, 40) } }],
  ['shorter than stated', { [PACK_KEY]: { body: pack().subarray(0, 40), length: pack().length } }],
  ['longer than stated', { [PACK_KEY]: { body: pack(), length: 40 } }]
])
  test(`a pack that is ${name} leaves the corpus JSON to load`, async () => {
    objects = { [JSON_KEY]: live, ...held };
    assert.deepEqual(plain(await load()), ROWS);
    assert.deepEqual(read, [PACK_KEY, JSON_KEY]);
  });
