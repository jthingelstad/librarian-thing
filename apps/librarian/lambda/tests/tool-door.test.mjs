// The tool door (shared/tool-door.mts): how a tool result is rendered for
// tools/v1 (the thingelstad.com MCP) and /tools (the WebMCP page). These
// pins moved here from the Librarian's own /mcp tests when that door
// retired (2026-12-06); the protocol is mcp.thingelstad.com's now.
import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MCP_LAUNCH_TOOLS,
  RETIRED_TOOLS,
  mcpToolDeclarations,
  renderToolCallResult,
  toolFailureResult,
  validateToolArguments,
  invalidArgumentsResult
} from '../dist/shared/tool-door.mjs';

const parsed = (rendered) => JSON.parse(rendered.text);

test('the declarations are exactly the launch tools, with JSON schemas', () => {
  const declarations = mcpToolDeclarations();
  assert.deepEqual(declarations.map((tool) => tool.name).sort(), [...MCP_LAUNCH_TOOLS].sort());
  for (const tool of declarations) {
    assert.ok(tool.description.length > 10, tool.name);
    assert.equal(tool.inputSchema.type, 'object', tool.name);
  }
});

test('a result is stamped with the tool-surface version and keeps its content', () => {
  const rendered = renderToolCallResult('search_archive', { echoed: 'search_archive', input: { query: 'rss' } });
  assert.equal(rendered.isError, false);
  const body = parsed(rendered);
  assert.match(String(body.server_version), /^\d+\.\d+\.\d+\+tools\./);
  delete body.server_version;
  assert.deepEqual(body, { echoed: 'search_archive', input: { query: 'rss' } });
});

test('a tool that threw is an isError result, naming only the error class', () => {
  const rendered = toolFailureResult('get_source', new TypeError('secret detail'));
  assert.equal(rendered.isError, true);
  const body = parsed(rendered);
  assert.equal(body.code, 'internal_error');
  assert.match(body.error, /TypeError/);
  assert.doesNotMatch(rendered.text, /secret detail/);
});

test('oversized tool results are cut to valid JSON with an honest note', () => {
  const rendered = renderToolCallResult('get_source', { blob: 'x'.repeat(120000) });
  assert.ok(rendered.text.length <= 48000);
  const body = parsed(rendered);
  assert.equal(body.truncated.max_chars, 48000);
  assert.deepEqual(body.truncated.clipped, ['blob']);
  assert.equal(rendered.isError, false);
});

test('a long list loses whole items off its end, counted, and still parses', () => {
  const results = Array.from({ length: 300 }, (_v, index) => ({ id: `wt-${index}`, text: 'y'.repeat(400) }));
  const body = parsed(renderToolCallResult('search_archive', { results, total: 300 }));
  assert.ok(body.results.length > 1 && body.results.length < 300);
  assert.equal(body.results[0].id, 'wt-0', 'the ranked head survives');
  assert.equal(body.results.length + body.truncated.omitted.results, 300);
  assert.deepEqual(body.truncated.clipped, []);
  assert.match(body.truncated.hint, /Narrow the arguments \(/);
});

test('an {error} result goes out as isError with a code and a next step', () => {
  const rendered = renderToolCallResult('get_source', { error: 'Source not found.' });
  assert.equal(rendered.isError, true);
  const body = parsed(rendered);
  assert.equal(body.code, 'not_found');
  assert.ok(body.next.length > 10);
  const own = parsed(
    renderToolCallResult('get_source', { error: 'Nope.', code: 'not_configured', next: 'Ask later.' })
  );
  assert.deepEqual([own.code, own.next], ['not_configured', 'Ask later.']);
});

test('bad arguments are refused with what was wrong and what is accepted', () => {
  for (const [name, args, pattern] of [
    ['search_archive', { query: 'rss', limit: 50 }, /limit must be from 1 to 12/],
    ['search_archive', { query: 'rss', lmit: 5 }, /unknown argument "lmit"/],
    ['search_archive', {}, /query is required/],
    ['list_content', { source_kind: 'podcast', year_range: [2026, 2020] }, /year_range runs backwards/],
    ['get_source', { id: 'wt-1', format: 'html' }, /format must be one of/],
    ['get_source', { issue_number: 351 }, /unknown argument "issue_number"; id is required/],
    ['list_content', { year: 2020, year_range: [2019, 2020] }, /pass year or year_range, not both/],
    ['find_evidence', { claims: ['a', 'b', 'c', 'd', 'e'] }, /claims takes at most 4 items/],
    ['archive_gems', { mood: 'forgotten' }, /unknown argument "mood"/]
  ]) {
    const problems = validateToolArguments(name, args);
    assert.ok(problems.length, name);
    const rendered = invalidArgumentsResult(name, problems);
    assert.equal(rendered.isError, true, name);
    const body = parsed(rendered);
    assert.equal(body.code, 'bad_request');
    assert.match(body.error, pattern);
    assert.ok(body.accepted_arguments.length > 0);
  }
  // Either spelling of a scalar passes.
  assert.deepEqual(validateToolArguments('search_archive', { query: 'rss', limit: '5', year_range: ['2020', 2021] }), []);
});

test('a successful result carries structured content that parses to its text', () => {
  const rendered = renderToolCallResult('get_source', {
    applied: { format: 'full' },
    source: { id: 'wt-1', url: '/archive/1/' }
  });
  assert.equal(rendered.isError, false);
  assert.deepEqual(rendered.structured, JSON.parse(rendered.text));
  assert.equal(rendered.structured.source.url, 'https://weekly.thingelstad.com/archive/1/');
  assert.equal(renderToolCallResult('get_source', { error: 'Source not found.' }).structured, undefined);
});

test('the cap adds to a truncated block the tool already set', () => {
  const results = Array.from({ length: 300 }, (_v, index) => ({ id: `wt-${index}`, text: 'y'.repeat(400) }));
  const body = parsed(
    renderToolCallResult('search_archive', {
      results,
      total_count: 900,
      truncated: { omitted: { results: 600 }, hint: 'Raise limit (max 120) for more.' }
    })
  );
  assert.equal(body.results.length + body.truncated.omitted.results, 900);
  assert.match(body.truncated.hint, /^Raise limit \(max 120\) for more\. Or narrow the arguments/);
  assert.equal(body.truncated.max_chars, 48000);
});

test('cutting a paged list moves next_offset to the first item cut (2.1.0)', () => {
  const results = Array.from({ length: 120 }, (_v, index) => ({ id: `wt-${index}`, text: 'y'.repeat(400) }));
  const body = parsed(
    renderToolCallResult('list_content', {
      applied: { limit: 120, offset: 40 },
      total_count: 500,
      results,
      truncated: {
        omitted: { results: 380 },
        next_offset: 160,
        hint: 'results 41-160 of 500; call again with offset 160.'
      }
    })
  );
  assert.ok(body.results.length < 120);
  assert.equal(body.results.length + body.truncated.omitted.results, 500);
  assert.equal(body.truncated.next_offset, 40 + body.results.length, 'the next page starts at the first item cut');
  assert.match(body.truncated.hint, new RegExp(`offset ${40 + body.results.length}`));
  assert.doesNotMatch(body.truncated.hint, /offset 160/, "the tool's stale page is not promised");
});

test('a result that cannot be cut to fit is an error', () => {
  const wide = Object.fromEntries(Array.from({ length: 400 }, (_v, index) => [`k${index}`, 'z'.repeat(230)]));
  const rendered = renderToolCallResult('get_source', wide);
  assert.equal(rendered.isError, true);
  assert.equal(parsed(rendered).code, 'too_large');
  assert.equal(rendered.structured, undefined);
});

test('a retired tool names its replacement', () => {
  assert.match(RETIRED_TOOLS.entity_lens, /archive_lens/);
  assert.match(RETIRED_TOOLS.claim_check, /find_evidence/);
  assert.ok(!MCP_LAUNCH_TOOLS.includes('web_search'), 'a removed tool is not declared');
});

test('tool declarations carry human display titles', () => {
  const declarations = mcpToolDeclarations();
  const byName = new Map(declarations.map((tool) => [tool.name, tool]));
  assert.equal(byName.get('corpus_stats').title, 'Archive statistics');
  assert.equal(byName.get('source_neighborhood').title, 'Related sources');
  assert.equal(byName.get('currently_history').title, 'Reading, playing & watching');
  for (const tool of declarations) {
    assert.ok(tool.title && !tool.title.includes('_'), `${tool.name} has a human title`);
    assert.equal(tool.annotations.title, tool.title);
  }
});
