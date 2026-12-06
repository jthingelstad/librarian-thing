/**
 * The tool door: how an archive tool is declared, validated and rendered for
 * a caller outside the chat loop. Two doors use it: tools/v1, the
 * thingelstad.com MCP's contract (tools-v1.mts), and /tools, the WebMCP page
 * tools Thingy registers in the browser. The tool surface is the same
 * registry Thingy's own agent loop calls in-process: ARCHIVE_TOOLS for the
 * MCP, THINGY_ARCHIVE_TOOLS (the same tools without the saved links of
 * Linking Things) for Thingy's chat and its /tools page.
 *
 * Until 2026-12-06 this was mcp.mts and also spoke the MCP protocol for the
 * Librarian's own /mcp. That door retired with phase 4 of the
 * thingelstad.com MCP plan (docs/PLAN-2026-12-06-mcp-thingelstad-com.md);
 * the protocol, resources and prompts are mcp.thingelstad.com's now.
 */
import { PAGED_LISTS, mcpToolSpecs } from './archive-tools.mjs';
import { serverVersion, toolTitle } from './prompts.mjs';
import { absoluteSourceUrl } from './source-identity.mjs';

// Full read surface: every archive tool the chat agent binds.
export const MCP_LAUNCH_TOOLS = [
  'search_archive',
  'get_source',
  'archive_lens',
  'latest_content',
  'corpus_stats',
  'list_topics',
  'compare_eras',
  'search_faq',
  'quote_search',
  'find_links',
  'list_content',
  'source_neighborhood',
  'archive_gems',
  'find_evidence',
  'media_search',
  'currently_history',
  'top_references',
  'on_this_day',
  'fetch_page'
];

// The tools that reach past the archive to the live web. Every tool reads
// and nothing writes (readOnlyHint), and the MCP default for openWorldHint
// is true, so the closed-archive tools say false out loud.
const LIVE_WEB_TOOLS = new Set(['fetch_page']);

// Browser-facing subset served by the /tools route for the WebMCP page
// module: everything except the outbound-network tool - a page-hosted agent
// has its own web access, and asking this Lambda to fetch arbitrary URLs on
// a page agent's behalf is a different risk posture than reading the archive.
export const WEB_TOOLS = MCP_LAUNCH_TOOLS.filter((name) => name !== 'fetch_page');

// Tools 2.0.0 folded into others. A client with a cached tools/list still
// calls them; the answer names the replacement instead of "Unknown tool".
export const RETIRED_TOOLS: Record<string, string> = {
  entity_lens:
    'entity_lens was folded into archive_lens in 2.0.0: call archive_lens with topic, and aliases for other names (known aliases are added for you). Re-fetch tools/list.',
  claim_check:
    'claim_check became find_evidence in 2.0.0: pass claims (one to four statements); it returns the passages for each, and the verdict is yours. Re-fetch tools/list.'
};

// view_photo lives outside the ARCHIVE_TOOLS registry on purpose: its
// result is image content, which the chat loop binds on its own and the
// WebMCP page has no use for. The thingelstad.com MCP serves its own.
export const VIEW_PHOTO_TOOL = 'view_photo';

// The most a single tools/call returns (see fitToCap).
export const MCP_RESULT_MAX_CHARS = 48000;

type JsonRecord = Record<string, unknown>;

interface ToolSpecEntry {
  toolSpec?: {
    name?: string;
    description?: string;
    inputSchema?: { json?: JsonRecord };
  };
  // The MCP surface's own wording, where the chat's does not fit a client
  // with no app around it; the arguments it describes its own way
  // (inputProperties, laid over toolSpec's: the saved links of Linking
  // Things, which only the MCP reads); and the shape of a successful result.
  mcp?: { description?: string; inputProperties?: JsonRecord; outputSchema?: OutputSchema };
}

interface OutputSchema {
  type: 'object';
  properties?: Record<string, unknown>;
  required?: string[];
}

// What a result left out (archive-tools markTruncated, then fitToCap):
// counts by list path, clipped texts, the cap that cut it, and for a paged
// list (2.1.0) the offset the next page starts at.
const TRUNCATED_SCHEMA = {
  type: 'object',
  properties: {
    omitted: { type: 'object', additionalProperties: { type: 'integer' } },
    clipped: { type: 'array', items: { type: 'string' } },
    max_chars: { type: 'integer' },
    next_offset: { type: 'integer', minimum: 1 },
    hint: { type: 'string' }
  },
  required: ['hint'],
  additionalProperties: false
};

// Every registry tool's result carries these (withAppliedEcho, then
// renderToolCallResult); the spec declares only each tool's own keys.
function withEnvelope(schema: OutputSchema | undefined): OutputSchema {
  const own = schema || { type: 'object' };
  return {
    type: 'object',
    properties: {
      applied: { type: 'object' },
      ...(own.properties || {}),
      truncated: TRUNCATED_SCHEMA,
      server_version: { type: 'string' }
    },
    required: ['applied', ...(own.required || []), 'server_version']
  };
}

// Who a declaration is for. The MCP (tools/v1) gets every argument as it
// reads it, saved links included; Thingy (its WebMCP /tools page) gets the
// toolSpec arguments alone, which never name the saved links of Linking
// Things (Jamie, 2026-12-06: "links.thingelstad.xyz should be in the MCP
// but not in Thingy").
type DeclarationSurface = 'mcp' | 'thingy';

function toolDeclarations(names: string[], surface: DeclarationSurface) {
  const wanted = new Set(names);
  return (mcpToolSpecs() as ToolSpecEntry[])
    .filter((entry) => Boolean(entry.toolSpec?.name && wanted.has(entry.toolSpec.name)))
    .map(({ toolSpec, mcp }) => {
      const name = String(toolSpec!.name);
      const schema = (toolSpec!.inputSchema?.json || { type: 'object' }) as JsonRecord;
      const own = surface === 'mcp' ? mcp?.inputProperties : undefined;
      // A key keeps its place: the MCP's declarations read byte for byte as
      // they did before Thingy's arguments were split from them.
      const inputSchema = own ? { ...schema, properties: { ...(schema.properties as JsonRecord), ...own } } : schema;
      return {
        name,
        // Display name: MCP clients render title when present, so readers
        // see "Archive statistics" instead of a prettified identifier.
        title: toolTitle(name),
        annotations: { title: toolTitle(name), readOnlyHint: true, openWorldHint: LIVE_WEB_TOOLS.has(name) },
        description: String(mcp?.description || toolSpec!.description || ''),
        // validateToolArguments refuses an undeclared argument; the schema
        // says so.
        inputSchema: { ...inputSchema, additionalProperties: false },
        // A successful call's structuredContent conforms to this.
        outputSchema: withEnvelope(mcp?.outputSchema)
      };
    });
}

// The MCP's declarations (tools/v1), and what every door validates
// against: a Thingy call naming source_kind link passes the schema and is
// refused by the Thingy registry in words (THINGY_ARCHIVE_TOOLS).
export function mcpToolDeclarations(names: string[] = MCP_LAUNCH_TOOLS) {
  return toolDeclarations(names, 'mcp');
}

// What Thingy's /tools page lists: the same tools, without the saved links.
export function thingyToolDeclarations(names: string[] = WEB_TOOLS) {
  return toolDeclarations(names, 'thingy');
}

// ── Tool errors ─────────────────────────────────────────────────────────
// A tool that cannot answer says so: the result goes out with isError: true
// and one code from this closed set, plus one next step. Handlers may set
// `code` and `next` themselves; otherwise the message decides.
export const TOOL_ERROR_CODES = [
  'bad_request',
  'not_found',
  'not_configured',
  'upstream_error',
  'too_large',
  'internal_error'
] as const;
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

const NEXT_STEP: Record<ToolErrorCode, string> = {
  bad_request: "Check the arguments against this tool's input schema and call it again.",
  not_found: 'Find a valid id with search_archive, list_content or latest_content, then call again.',
  not_configured: 'This deployment does not offer that; use the archive tools instead.',
  upstream_error: 'The outside service failed; try again later or answer from the archive.',
  too_large: 'Narrow the arguments and call again.',
  internal_error: 'Try again; if it keeps failing, answer from another tool.'
};

function errorCodeFor(message: string): ToolErrorCode {
  if (/not found/i.test(message)) return 'not_found';
  if (/not configured/i.test(message)) return 'not_configured';
  if (/is required|needs a|must be|unknown argument/i.test(message)) return 'bad_request';
  return 'upstream_error';
}

export function toolErrorRecord(result: JsonRecord): JsonRecord {
  const message = String(result.error);
  const declared = String(result.code || '');
  const code = (TOOL_ERROR_CODES as readonly string[]).includes(declared)
    ? (declared as ToolErrorCode)
    : errorCodeFor(message);
  const next = typeof result.next === 'string' && result.next ? result.next : NEXT_STEP[code];
  return { ...result, error: message, code, next };
}

// ── Argument validation ────────────────────────────────────────────────
// Arguments are checked against the declared schema BEFORE any quota is
// spent, so a malformed call costs nothing and says what was wrong. Scalars
// are accepted in either spelling a client might send ("12" for 12); an
// unknown argument, a bad enum, an out-of-range number, a text past its
// maxLength, an inverted
// year_range, or year and year_range together is refused.
interface ArgSchema {
  type?: string | string[];
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  minItems?: number;
  maxItems?: number;
  maxLength?: number;
  items?: ArgSchema;
  properties?: Record<string, ArgSchema>;
  required?: string[];
}

function matchesType(value: unknown, type: string) {
  if (type === 'string') return typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));
  if (type === 'integer') return Number.isInteger(value) || (typeof value === 'string' && /^\s*-?\d+\s*$/.test(value));
  if (type === 'number')
    return (
      (typeof value === 'number' && Number.isFinite(value)) ||
      (typeof value === 'string' && value.trim() !== '' && Number.isFinite(Number(value)))
    );
  if (type === 'boolean') return typeof value === 'boolean' || value === 'true' || value === 'false';
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
  return true;
}

function checkValue(path: string, value: unknown, schema: ArgSchema, problems: string[]) {
  if (value === null || value === undefined) return;
  const types = schema.type ? (Array.isArray(schema.type) ? schema.type : [schema.type]) : [];
  if (types.length && !types.some((type) => matchesType(value, type))) {
    problems.push(`${path} must be ${types.join(' or ')}`);
    return;
  }
  // A term longer than the matcher compiles (QA2 L2-6), in characters.
  if (typeof value === 'string' && typeof schema.maxLength === 'number') {
    const length = Array.from(value).length;
    if (length > schema.maxLength)
      problems.push(`${path} takes at most ${schema.maxLength} characters (got ${length})`);
  }
  if (schema.enum && !schema.enum.includes(value)) {
    problems.push(`${path} must be one of ${schema.enum.map((option) => JSON.stringify(option)).join(', ')}`);
  }
  if (typeof schema.minimum === 'number' || typeof schema.maximum === 'number') {
    const number = Number(value);
    if (
      Number.isFinite(number) &&
      ((typeof schema.minimum === 'number' && number < schema.minimum) ||
        (typeof schema.maximum === 'number' && number > schema.maximum))
    ) {
      // One bound reads as one bound (QA M2-7: "must be from 0 to -").
      problems.push(
        typeof schema.minimum === 'number' && typeof schema.maximum === 'number'
          ? `${path} must be from ${schema.minimum} to ${schema.maximum}`
          : typeof schema.minimum === 'number'
            ? `${path} must be at least ${schema.minimum}`
            : `${path} must be at most ${schema.maximum}`
      );
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems)
      problems.push(`${path} needs at least ${schema.minItems} items`);
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems)
      problems.push(`${path} takes at most ${schema.maxItems} items`);
    if (schema.items) value.forEach((item, index) => checkValue(`${path}[${index}]`, item, schema.items!, problems));
  }
}

// A blank filter read as an absent one and widened to everything:
// find_links url:"", id:"  " or domain:"" listed all 36,523 links, and
// applied said nothing (QA2 links residue; Jamie, 2026-10-01, QA3 Q3:
// refuse). Every argument that names a source, link, host or subject is
// refused blank or whitespace; a required one is "required".
const BLANK_REFUSED = new Set(['id', 'url', 'domain', 'topic', 'section', 'section_family', 'category', 'theme']);

export function validateToolArguments(name: string, args: unknown): string[] {
  if (args !== undefined && (args === null || typeof args !== 'object' || Array.isArray(args))) {
    return ['arguments must be an object'];
  }
  const record = (args || {}) as JsonRecord;
  const schema = (mcpToolDeclarations([name])[0]?.inputSchema || {}) as ArgSchema;
  const properties = schema.properties || {};
  const problems: string[] = [];
  for (const key of Object.keys(record)) {
    if (!(key in properties)) problems.push(`unknown argument "${key}"`);
  }
  const blank = (value: unknown) => typeof value === 'string' && !value.trim();
  for (const key of schema.required || []) {
    if (record[key] === undefined || record[key] === null || blank(record[key])) problems.push(`${key} is required`);
  }
  for (const [key, value] of Object.entries(record)) {
    if (key in properties) checkValue(key, value, properties[key], problems);
    if (!(key in properties) || !BLANK_REFUSED.has(key) || (schema.required || []).includes(key)) continue;
    if (blank(value) || (Array.isArray(value) && value.some(blank))) {
      problems.push(`${key} is blank: give it a value, or leave ${key} out to apply no ${key} filter`);
    }
  }
  for (const key of ['year_range', 'year_a', 'year_b']) {
    const range = record[key];
    if (Array.isArray(range) && range.length === 2 && Number(range[0]) > Number(range[1])) {
      problems.push(`${key} runs backwards: [${range[0]}, ${range[1]}] should be [${range[1]}, ${range[0]}]`);
    }
  }
  if (
    record.year !== undefined &&
    record.year !== null &&
    record.year_range !== undefined &&
    record.year_range !== null
  ) {
    problems.push('pass year or year_range, not both');
  }
  return problems;
}

/** The error record for arguments that fail validation (the chat loop's form). */
export function invalidArgumentsRecord(name: string, problems: string[]): JsonRecord {
  const spec = mcpToolDeclarations([name])[0];
  const accepted = Object.keys((spec?.inputSchema as { properties?: Record<string, unknown> })?.properties || {});
  return toolErrorRecord({
    error: `Invalid arguments for ${name}: ${problems.join('; ')}.`,
    code: 'bad_request',
    accepted_arguments: accepted
  });
}

/** The isError result for arguments that fail validation. */
export function invalidArgumentsResult(name: string, problems: string[], options: RenderOptions = {}) {
  return renderToolCallResult(name, invalidArgumentsRecord(name, problems), options);
}

// ── Rendering under the cap ────────────────────────────────────────────
// Tool results are sized for the Bedrock loop, where 200KB of evidence is
// cheap context. MCP clients pay for every byte, so a result is cut to fit
// MCP_RESULT_MAX_CHARS - structurally, so it always parses: whole items
// come off the end of the largest list first (results are ranked), then the
// longest text is clipped, and a `truncated` block says what went where. A
// handler that already cut something (a limit, a long body) set `truncated`
// itself; the cap adds to it rather than replacing it.

interface Found {
  path: string;
  size: number;
  array?: unknown[];
  parent?: JsonRecord | unknown[];
  key?: string | number;
  text?: string;
}

function survey(
  value: unknown,
  path: string,
  arrays: Found[],
  strings: Found[],
  parent?: JsonRecord | unknown[],
  key?: string | number
) {
  if (typeof value === 'string') {
    strings.push({ path, size: value.length, parent, key, text: value });
    return;
  }
  if (Array.isArray(value)) {
    arrays.push({ path, size: JSON.stringify(value).length, array: value });
    value.forEach((item, index) => survey(item, `${path}[]`, arrays, strings, value, index));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [childKey, child] of Object.entries(value as JsonRecord)) {
      if (!path && childKey === 'truncated') continue;
      survey(child, path ? `${path}.${childKey}` : childKey, arrays, strings, value as JsonRecord, childKey);
    }
  }
}

function priorTruncation(result: JsonRecord) {
  const prior = (result.truncated && typeof result.truncated === 'object' ? result.truncated : {}) as JsonRecord;
  const omitted = {
    ...((prior.omitted && typeof prior.omitted === 'object' ? prior.omitted : {}) as Record<string, number>)
  };
  const clipped = Array.isArray(prior.clipped) ? prior.clipped.map(String) : [];
  const nextOffset = typeof prior.next_offset === 'number' ? prior.next_offset : null;
  return { omitted, clipped, hint: typeof prior.hint === 'string' ? prior.hint : '', nextOffset };
}

// paged names the list the tool pages by offset (PAGED_LISTS): cutting it
// moves next_offset back to the first item cut, and the hint says so - the
// tool's own hint named a page the caller never received (currently_history
// once said "the 120 newest are shown" over 64).
function nestedLength(value: unknown, path: string): number {
  const [head, ...rest] = path.split('[].');
  const child = value && typeof value === 'object' ? (value as JsonRecord)[head] : undefined;
  if (!Array.isArray(child)) return 0;
  return rest.length
    ? child.reduce<number>((sum, item) => sum + nestedLength(item, rest.join('[].')), 0)
    : child.length;
}

function fitToCap(result: JsonRecord, max: number, hint: string, paged = '') {
  let text = JSON.stringify(result);
  if (text.length <= max) return { text, truncated: Boolean(result.truncated), tooLarge: false };
  const working = JSON.parse(text) as JsonRecord;
  const prior = priorTruncation(working);
  const { omitted, clipped } = prior;
  let nextOffset = prior.nextOffset;
  let hints =
    prior.hint && prior.hint !== hint ? `${prior.hint} Or ${hint}.` : `${hint[0].toUpperCase()}${hint.slice(1)}.`;
  for (let round = 0; round < 400; round++) {
    working.truncated = {
      max_chars: max,
      omitted,
      clipped,
      ...(nextOffset !== null ? { next_offset: nextOffset } : {}),
      hint: hints
    };
    text = JSON.stringify(working);
    const over = text.length - max;
    if (over <= 0) return { text, truncated: true, tooLarge: false };
    const arrays: Found[] = [];
    const strings: Found[] = [];
    survey(working, '', arrays, strings);
    const list = arrays.filter((found) => found.array!.length > 1).sort((a, b) => b.size - a.size)[0];
    const longest = strings.sort((a, b) => b.size - a.size)[0];
    const nested = paged.includes('[]') && list && paged.startsWith(`${list.path}[].`);
    if (nested) {
      // A per-group paged list (on_this_day years[].items): cut every group
      // to the same depth so one next_offset pages them all; dropping whole
      // groups would hide their items from every page (QA2 T2-1).
      const groups = arrays.filter((found) => found.path === paged);
      const depth = Math.max(0, ...groups.map((found) => found.array!.length));
      if (depth > 1) {
        const cap = depth - 1;
        let dropped = 0;
        for (const found of groups) {
          const extra = found.array!.length - cap;
          if (extra > 0) {
            found.array!.splice(cap, extra);
            dropped += extra;
          }
        }
        omitted[paged] = (omitted[paged] || 0) + dropped;
        const applied = (working.applied || {}) as JsonRecord;
        nextOffset = (Number(applied.offset) || 0) + cap;
        hints = `Cut to fit ${max} characters at ${cap} ${paged} in each group; call again with offset ${nextOffset} for the rest.`;
        continue;
      }
    }
    if (list && paged.startsWith(`${list.path}[].`)) {
      // Dropping whole groups: their items are omitted too, and no offset
      // reaches them, so the hint names the groups instead of a next page.
      const items = list.array!;
      const drop = Math.min(items.length - 1, Math.max(1, Math.ceil(over / (list.size / items.length))));
      const gone = items.splice(items.length - drop, drop);
      const leaf = paged.slice(list.path.length + 3);
      omitted[list.path] = (omitted[list.path] || 0) + drop;
      omitted[paged] = (omitted[paged] || 0) + gone.reduce<number>((sum, group) => sum + nestedLength(group, leaf), 0);
      nextOffset = null;
      hints = `Cut to fit ${max} characters at ${items.length} of the ${list.path}; ${hint}.`;
      continue;
    }
    if (list && (!longest || list.size >= longest.size)) {
      const items = list.array!;
      const perItem = list.size / items.length;
      const drop = Math.min(items.length - 1, Math.max(1, Math.ceil(over / perItem)));
      items.splice(items.length - drop, drop);
      omitted[list.path] = (omitted[list.path] || 0) + drop;
      if (paged && list.path === paged) {
        const applied = (working.applied || {}) as JsonRecord;
        nextOffset = (Number(applied.offset) || 0) + items.length;
        hints = `Cut to fit ${max} characters at ${items.length} ${paged}; call again with offset ${nextOffset} for the rest.`;
      }
      continue;
    }
    if (longest && longest.size > 240) {
      const keep = Math.max(200, longest.size - over - 80);
      (longest.parent as Record<string | number, unknown>)[longest.key!] = `${longest.text!.slice(0, keep)}…`;
      if (!clipped.includes(longest.path)) clipped.push(longest.path);
      continue;
    }
    break;
  }
  return {
    text: JSON.stringify({
      ...toolErrorRecord({ error: 'The result was too large to return.', code: 'too_large', next: hint }),
      server_version: serverVersion()
    }),
    truncated: true,
    tooLarge: true
  };
}

function narrowingHint(name: string) {
  const spec = mcpToolDeclarations([name])[0];
  const paramNames = Object.keys((spec?.inputSchema as { properties?: Record<string, unknown> })?.properties || {});
  return paramNames.length
    ? `narrow the arguments (${paramNames.join(', ')}) for a complete result`
    : 'ask a narrower question for a complete result';
}

// The corpus keeps Weekly Thing URLs site-relative (/archive/351/) because
// the weekly site renders them; a client outside that site cannot resolve
// them, so the doors send every url absolute. Only *url keys are touched.
function absoluteUrls(value: unknown, key = ''): unknown {
  if (typeof value === 'string') {
    return /(^|_)url$/.test(key) && value.startsWith('/') && !value.startsWith('//') ? absoluteSourceUrl(value) : value;
  }
  if (Array.isArray(value)) return value.map((item) => absoluteUrls(item, key));
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as JsonRecord).map(([childKey, child]) => [childKey, absoluteUrls(child, childKey)])
    );
  }
  return value;
}

// Shared by MCP tools/call and the /tools web route so the two surfaces can
// never drift: an {error} result becomes an isError result with a code and a
// next step; anything else is stamped with server_version, its urls made
// absolute, and fitted under the cap. structured is the same result as an
// object, for MCP's structuredContent; error results carry none.
// An error is held to the budget too: its message can echo what the caller
// sent (an undeclared argument's name), so a long one is clipped, keeping the
// code and the next step, and the result says it was cut.
function fitErrorToCap(errorRecord: JsonRecord, max: number) {
  let text = JSON.stringify(errorRecord);
  if (text.length <= max) return { text, truncated: false, isError: true };
  const message = String(errorRecord.error || '');
  const marker = { max_chars: max, clipped: ['error'] };
  const room = max - JSON.stringify({ ...errorRecord, error: '', truncated: marker }).length - 1;
  const trimmed: JsonRecord = { ...errorRecord, error: `${message.slice(0, Math.max(0, room))}…`, truncated: marker };
  text = JSON.stringify(trimmed);
  if (text.length > max) {
    // The other fields alone overrun a very small budget: keep the code.
    const { code, server_version } = errorRecord;
    text = JSON.stringify({ error: message.slice(0, 200), code, server_version, truncated: marker }).slice(0, max);
  }
  return { text, truncated: true, isError: true };
}

// tools/v1 callers (the thingelstad.com MCP) render under their own budget
// and stamp their own version: the result is theirs to serve. Every other
// door takes the defaults.
export interface RenderOptions {
  maxChars?: number;
  version?: string;
}

export function renderToolCallResult(
  name: string,
  invoked: unknown,
  options: RenderOptions = {}
): { text: string; truncated: boolean; isError: boolean; structured?: JsonRecord } {
  const version = options.version || serverVersion();
  const maxChars = options.maxChars || MCP_RESULT_MAX_CHARS;
  const record =
    invoked && typeof invoked === 'object' && !Array.isArray(invoked)
      ? (absoluteUrls(invoked) as JsonRecord)
      : { result: invoked ?? null };
  if (typeof record.error === 'string' && record.error) {
    return fitErrorToCap({ ...toolErrorRecord(record), server_version: version }, maxChars);
  }
  const { text, truncated, tooLarge } = fitToCap(
    { ...record, server_version: version },
    maxChars,
    narrowingHint(name),
    PAGED_LISTS[name]
  );
  if (tooLarge) return { text, truncated, isError: true };
  return { text, truncated, isError: false, structured: JSON.parse(text) as JsonRecord };
}

/** A tool that threw: the isError result, naming only the error class. */
export function toolFailureResult(name: string, error: unknown, options: RenderOptions = {}) {
  return renderToolCallResult(
    name,
    {
      error: `Tool ${name} failed: ${error instanceof Error ? error.constructor.name : 'error'}`,
      code: 'internal_error'
    },
    options
  );
}

// Kept for callers that only want the text.
export function renderToolResultText(name: string, invoked: unknown) {
  const { text, truncated } = renderToolCallResult(name, invoked);
  return { text, truncated };
}

// Defined beside the prompt fingerprint so archive tools can stamp it too.
export { serverVersion };
