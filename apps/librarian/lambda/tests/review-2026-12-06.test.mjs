// The outside review of the thingelstad.com MCP (2026-12-06): alt over the
// vision description, the blog's one address, a neighbourhood's links
// without the source repeated, and corpus_stats pointers and terms.
import assert from 'node:assert/strict';
import test from 'node:test';
import { ARCHIVE_TOOLS } from '../dist/shared/archive-tools.mjs';
import { canonicalBlogUrl, prewarmArchive, primeCorpusCachesForTests } from '../dist/shared/retrieval.mjs';

process.env.LIBRARIAN_RERANK_ENABLED = '0';

const OLD_URL = 'http://micro.thingelstad.com/2018/03/04/tidepools-at-dawn.html';
const MB_URL = 'http://jthingelstad.micro.blog/2017/02/01/kubb-in-january.html';
const WWW = (url) => url.replace(/^https?:\/\/[^/]+/, 'https://www.thingelstad.com');

function fixtures() {
  const chunk = (microblog_id, url, publish_date, text) => ({
    id: `blog:${microblog_id}:0:a`,
    microblog_id,
    source_kind: 'blog',
    url,
    publish_date,
    issue_year: Number(publish_date.slice(0, 4)),
    section: 'Blog post',
    text
  });
  return {
    weekly_thing: {
      issues: [],
      chunks: [],
      media: [
        {
          source_kind: 'weekly_thing',
          issue_number: 300,
          publish_date: '2018-03-10T12:00:00Z',
          url: 'https://files.thingelstad.com/weekly-thing/300/anemone.jpg',
          canonical_url: 'https://www.thingelstad.com/uploads/2018/anemone.jpg',
          copy_of_microblog_id: 7001,
          alt: '',
          description: 'A plate of pastries.'
        }
      ],
      links: [
        {
          corpus_kind: 'weekly_thing',
          issue_number: 300,
          url: 'https://www.thingelstad.com/2018/03/04/tidepools-at-dawn.html',
          target_post_url: OLD_URL,
          section: 'Journal'
        }
      ]
    },
    blog: {
      post_count: 2,
      posts: [
        { microblog_id: 7001, subject: 'Tidepools at dawn', publish_date: '2018-03-04', url: OLD_URL },
        { microblog_id: 7002, subject: 'Kubb in January', publish_date: '2017-02-01', url: MB_URL }
      ],
      chunks: [
        chunk(7001, OLD_URL, '2018-03-04', 'We walked to the tidepools at dawn and found anemones.'),
        chunk(7002, MB_URL, '2017-02-01', 'Kubb on the frozen lake in January, the batons skidding.')
      ],
      links: [
        {
          corpus_kind: 'blog',
          microblog_id: 7001,
          post_url: OLD_URL,
          url: 'https://example.com/anemones',
          text: 'anemones',
          context: 'anemones',
          section: 'Blog post'
        }
      ],
      media: [
        {
          source_kind: 'blog',
          microblog_id: 7001,
          source_url: OLD_URL,
          publish_date: '2018-03-04',
          url: 'https://www.thingelstad.com/uploads/2018/anemone.jpg',
          alt: 'Green anemones in a tidepool',
          description: 'A bowl of soup on a wooden table.'
        },
        {
          source_kind: 'blog',
          microblog_id: 7002,
          source_url: MB_URL,
          publish_date: '2017-02-01',
          url: 'https://www.thingelstad.com/uploads/2017/kubb.jpg',
          alt: 'image',
          description: 'Wooden kubb blocks standing on snow.'
        }
      ]
    },
    podcast: { episodes: [], chunks: [], links: [] }
  };
}

test('canonicalBlogUrl moves every old blog host to www, and leaves other sites alone', () => {
  assert.equal(canonicalBlogUrl(OLD_URL), WWW(OLD_URL));
  assert.equal(canonicalBlogUrl(MB_URL), WWW(MB_URL));
  assert.equal(canonicalBlogUrl('http://thingelstad.com/a.html'), 'https://www.thingelstad.com/a.html');
  assert.equal(canonicalBlogUrl('http://www.thingelstad.com/a.html'), 'https://www.thingelstad.com/a.html');
  for (const other of [
    'https://weekly.thingelstad.com/archive/1/',
    'https://files.thingelstad.com/x.jpg',
    'https://micro.thingelstad.community/x',
    '/archive/300/'
  ]) {
    assert.equal(canonicalBlogUrl(other), other);
  }
});

test('blog sources carry the www address, and get_source still takes the old ones', async () => {
  primeCorpusCachesForTests(fixtures());
  const byId = await ARCHIVE_TOOLS.get_source({ id: 'blog-7001' }, { scope: 'all' });
  assert.equal(byId.source.url, WWW(OLD_URL), JSON.stringify(byId).slice(0, 300));
  for (const url of [OLD_URL, WWW(OLD_URL), 'https://micro.thingelstad.com/2018/03/04/tidepools-at-dawn.html']) {
    const out = await ARCHIVE_TOOLS.get_source({ id: url }, { scope: 'all' });
    assert.equal(out.source?.id, 'blog-7001', `${url}: ${JSON.stringify(out).slice(0, 300)}`);
  }
  const old = await ARCHIVE_TOOLS.get_source({ id: MB_URL }, { scope: 'all' });
  assert.equal(old.source?.id, 'blog-7002');
  assert.equal(old.source.url, WWW(MB_URL));
});

test('a photo with an authored alt shows the alt alone; a placeholder alt gives way to the description', async () => {
  primeCorpusCachesForTests(fixtures());
  const anemone = await ARCHIVE_TOOLS.media_search({ query: 'anemones' }, { scope: 'blog' });
  const photo = anemone.results.find((item) => /anemone\.jpg$/.test(item.image_url || item.url));
  assert.ok(photo, JSON.stringify(anemone).slice(0, 400));
  assert.equal(photo.alt, 'Green anemones in a tidepool');
  assert.ok(!('description' in photo), 'the contradicting description is dropped');
  const soup = await ARCHIVE_TOOLS.media_search({ query: 'soup' }, { scope: 'blog' });
  assert.ok(
    !soup.results.some((item) => /anemone\.jpg$/.test(item.image_url || item.url)),
    'a word only the dropped description has does not find the photo'
  );
  const pastries = await ARCHIVE_TOOLS.media_search({ query: 'pastries' }, { scope: 'all' });
  assert.equal(pastries.total_count, 0, "a copy's own description gives way to its blog photo's alt");
  const copy = await ARCHIVE_TOOLS.media_search({ query: 'anemones' }, { scope: 'all' });
  assert.equal(copy.total_count, 1, 'the issue copy folds into its blog photo');
  const [shown] = copy.results;
  assert.equal(shown.alt, 'Green anemones in a tidepool', JSON.stringify(shown));
  assert.deepEqual(shown.also_in_issues, [300]);
  assert.ok(!('description' in shown));
  const kubb = await ARCHIVE_TOOLS.media_search({ query: 'kubb snow' }, { scope: 'blog' });
  const blocks = kubb.results.find((item) => /kubb\.jpg$/.test(item.image_url || item.url));
  assert.ok(blocks, JSON.stringify(kubb).slice(0, 400));
  assert.ok(!('alt' in blocks) || blocks.alt === undefined, 'a placeholder alt is no alt');
  assert.equal(blocks.description, 'Wooden kubb blocks standing on snow.');
});

test("source_neighborhood's outgoing links do not repeat the source", async () => {
  primeCorpusCachesForTests(fixtures());
  const out = await ARCHIVE_TOOLS.source_neighborhood({ id: 'blog-7001' }, { scope: 'all' });
  assert.equal(out.source.id, 'blog-7001');
  assert.equal(out.outgoing_links.length, 1);
  const [link] = out.outgoing_links;
  for (const field of ['id', 'subject', 'url', 'publish_date', 'microblog_id', 'source_kind']) {
    assert.ok(!(field in link), `${field} is the source's, not the link's`);
  }
  assert.equal(link.destination_url, 'https://example.com/anemones');
  assert.ok(!('context' in link), 'a context that only repeats the link text is dropped');
});

test('corpus_stats oldest and newest are pointers to a source', async () => {
  primeCorpusCachesForTests(fixtures());
  const out = await ARCHIVE_TOOLS.corpus_stats({ source_kind: 'blog', limit: 3 }, { scope: 'all' });
  const [blog] = out.sources;
  for (const end of [blog.oldest, blog.newest]) {
    assert.deepEqual(
      Object.keys(end)
        .filter((key) => end[key] !== undefined)
        .sort(),
      ['date', 'id', 'publish_date', 'source_kind', 'subject', 'url'],
      JSON.stringify(end)
    );
    assert.match(end.url, /^https:\/\/www\.thingelstad\.com\//);
  }
  const terms = (blog.yearly_signals || []).flatMap((year) => year.top_text_terms || []);
  for (const stop of ['january', 'image', 'wooden', 'the']) assert.ok(!terms.includes(stop), `${stop} in ${terms}`);
});

test('the archive server loads its corpora behind listen, and can be switched off', async () => {
  const saved = { bucket: process.env.CORPUS_BUCKET, prewarm: process.env.LIBRARIAN_PREWARM };
  try {
    delete process.env.CORPUS_BUCKET;
    assert.deepEqual(await prewarmArchive(), { skipped: 'no_bucket' });
    process.env.CORPUS_BUCKET = 'test-bucket';
    process.env.LIBRARIAN_PREWARM = 'off';
    assert.deepEqual(await prewarmArchive(), { skipped: 'off' });
    delete process.env.LIBRARIAN_PREWARM;
    primeCorpusCachesForTests(fixtures());
    const { steps } = await prewarmArchive();
    assert.deepEqual(Object.keys(steps), ['reference', 'weekly_thing', 'keyword_index', 'blog', 'podcast']);
    for (const [name, value] of Object.entries(steps)) assert.equal(typeof value, 'number', `${name}: ${value}`);
  } finally {
    if (saved.bucket === undefined) delete process.env.CORPUS_BUCKET;
    else process.env.CORPUS_BUCKET = saved.bucket;
    if (saved.prewarm === undefined) delete process.env.LIBRARIAN_PREWARM;
    else process.env.LIBRARIAN_PREWARM = saved.prewarm;
  }
});
