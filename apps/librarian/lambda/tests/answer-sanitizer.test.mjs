import assert from 'node:assert/strict';
import test from 'node:test';
import { sanitizeAnswerProse } from '../dist/shared/answer-sanitizer.mjs';

test('removes archive URL sentence from latest-content prose', () => {
  const answer =
    'Weekly Thing — WT350, published May 30, 2026. The archive URL is `/archive/350/`.\n\nBlog — newest post.';

  const out = sanitizeAnswerProse(answer);

  assert.equal(out, 'Weekly Thing — WT350, published May 30, 2026.\n\nBlog — newest post.');
  assert.doesNotMatch(out, /\/archive\/350/);
});

test('replaces raw Weekly Thing archive links with WT citations', () => {
  const answer = 'See https://weekly.thingelstad.com/archive/350/ and /archive/349/ for context.';

  const out = sanitizeAnswerProse(answer);

  assert.equal(out, 'See WT350 and WT349 for context.');
});

test('preserves archive URLs used as Markdown link destinations', () => {
  const answer =
    '[![Archive photo](https://cdn.example.com/photo.jpg)](https://www.thingelstad.com/archive/348/)\n\n' +
    '[WT348](https://weekly.thingelstad.com/archive/348/) and [WT349](/archive/349/)';

  const out = sanitizeAnswerProse(answer);

  assert.equal(out, answer);
});

test('wraps raw urls as markdown links without touching existing ones', () => {
  const answer = 'Read [Thingy](https://thingy.thingelstad.com/) but not https://example.com/raw.';

  const out = sanitizeAnswerProse(answer);

  assert.equal(
    out,
    'Read [Thingy](https://thingy.thingelstad.com/) but not [example.com/raw](https://example.com/raw).'
  );
});

test('removes leading tool-process narration from answers', () => {
  const answer =
    'The Switzerland hike is compelling, but let me pull up the full text first.\n\nI have everything I need. Let me tell it.\n\n---\n\nHere is the story from the archive.';

  const out = sanitizeAnswerProse(answer);

  assert.equal(out, 'Here is the story from the archive.');
});

test('removes leading process narration without paragraph breaks', () => {
  const answer = "I've found it — a perfect post. Let me pull the full context.Here's a story from the archive.";

  const out = sanitizeAnswerProse(answer);

  assert.equal(out, "Here's a story from the archive.");
});

test('removes got-what-i-need process narration', () => {
  const answer = "I've got what I need. Here's a useful answer from an old post.";

  const out = sanitizeAnswerProse(answer);

  assert.equal(out, "Here's a useful answer from an old post.");
});

test('removes have-enough synthesis process narration', () => {
  const answer =
    'Good. I have enough to build a sharp thesis and map the evidence. Let me synthesize.\n\n---\n\n## The Sharpest Thesis\n\nA real answer.';

  const out = sanitizeAnswerProse(answer);

  assert.equal(out, '## The Sharpest Thesis\n\nA real answer.');
});

test('removes now-have-picture narration with a put-this-together preamble', () => {
  const answer =
    'Now I have a rich view of the archive. Let me put this together.\n\n## The Throughline\n\nA real answer.';

  const out = sanitizeAnswerProse(answer);

  assert.equal(out, '## The Throughline\n\nA real answer.');
});

test('removes let-me-dig process narration', () => {
  const answer = 'Let me dig into the archive to map that out.\n\n## Thingy Trail\n\n1. A real answer.';

  const out = sanitizeAnswerProse(answer);

  assert.equal(out, '## Thingy Trail\n\n1. A real answer.');
});

test('removes leaked preflight annotations from reader-facing prose', () => {
  const answer =
    "I can't help infer that private detail.\n\n(Preflight: privacy_refusal/direct · reason: sensitive personal characteristic)";

  const out = sanitizeAnswerProse(answer);

  assert.equal(out, "I can't help infer that private detail.");
  assert.doesNotMatch(out, /Preflight/i);
});

test('removes tool-name narration blocks (the 2026-08-29 leak class)', () => {
  const raw =
    'The quote_search for "my words are mine" returned the exact issue. I have a good picture now.\n\n' +
    'Jamie wrote that line in WT348.';
  assert.equal(sanitizeAnswerProse(raw), 'Jamie wrote that line in WT348.');
});

test('removes let-me-compile narration before an inline answer marker', () => {
  const raw = 'archive_lens shows the full run. Let me compile the timeline. Here is the story:\n\nIt starts in 2018.';
  assert.equal(sanitizeAnswerProse(raw), 'Here is the story:\n\nIt starts in 2018.');
});

test('keeps prose that legitimately contains snake_case identifiers', () => {
  const raw = 'Jamie renamed the field to issue_number in the corpus schema and wrote about why.';
  assert.equal(sanitizeAnswerProse(raw), raw);
});

test('a bare address becomes a link that opens, whatever stands round it', () => {
  const go = 'https://en.wikipedia.org/wiki/Go_(game)';
  const cases = [
    [`See ${go} today.`, `See [en.wikipedia.org/wiki/Go_(game)](${go}) today.`],
    [`Go (${go}).`, `Go ([en.wikipedia.org/wiki/Go_(game)](${go})).`],
    ['**https://example.com/a**', '**[example.com/a](https://example.com/a)**'],
    ['_https://example.com/a_', '_[example.com/a](https://example.com/a)_'],
    ['at https://example.com/a?t=b_ now', 'at [example.com/a?t=b_](https://example.com/a?t=b_) now'],
    [
      'at https://example.com/s?filter[category]=news.',
      'at [example.com/s?filter[category]=news](https://example.com/s?filter[category]=news).'
    ],
    ['[the full\narticle](https://example.com/article)', '[the full\narticle](https://example.com/article)'],
    ['[a \\] b](https://example.com/article_(x))', '[a \\] b](https://example.com/article_(x))'],
    ['<https://example.com/a>', '[example.com/a](https://example.com/a)'],
    ['(see https://example.com/a) ok', '(see [example.com/a](https://example.com/a)) ok']
  ];
  for (const [given, want] of cases) assert.equal(sanitizeAnswerProse(given), want);
});

test('an address already in a link, or in code, is left as written', () => {
  for (const text of [
    '[https://example.com/a](https://example.com/a) says so.',
    '[Go](https://en.wikipedia.org/wiki/Go_(game)).',
    '[Go](https://example.com/a "https://example.com/b")',
    'Run `curl https://example.com/a` first.'
  ]) {
    assert.equal(sanitizeAnswerProse(text), text);
  }
});
