// tools/v1: the Librarian's tool contract for the thingelstad.com MCP
// (mcp.thingelstad.com, docs/PLAN-2026-12-06-mcp-thingelstad-com.md).
//
// The MCP owns the protocol, the sign-in, the accounts and the quotas; the
// Librarian owns the tools and how their results are rendered. One request
// shape, POST /tools/v1 on the archive Web Function's live endpoint, signed
// with SigV4 by a principal the account trusts (the endpoint is IamAuth). It
// is never routed through CloudFront: the route refuses any request that
// carries CloudFront's X-Amz-Cf-Id, so a viewer can never reach it, whatever
// a distribution's behaviors say.
//
//   { action: 'list' }
//     -> { contract: 'tools/v1', tools, retired_tools, fingerprint, librarian_version }
//   { action: 'call', name, arguments, caller: { account, client, entitlements },
//     render: { max_chars, server_version } }
//     -> { outcome, is_error, truncated, text, structured?, librarian_version }
//
// outcome is ok, tool_error, invalid_arguments or failed. invalid_arguments
// means the tool never ran, so the caller spends no quota on it. The result
// text is rendered here, under the caller's budget and stamped with the
// caller's version, so the MCP serves it as is. Nothing here writes an audit
// row: the MCP keeps its own record of who called what.
import crypto from 'node:crypto';
import {
  MCP_LAUNCH_TOOLS,
  MCP_RESULT_MAX_CHARS,
  RETIRED_TOOLS,
  invalidArgumentsResult,
  mcpToolDeclarations,
  renderToolCallResult,
  toolFailureResult,
  validateToolArguments
} from './tool-door.mjs';
import { serverVersion } from './prompts.mjs';

type JsonRecord = Record<string, unknown>;

export const TOOLS_V1_CONTRACT = 'tools/v1';
// The smallest budget a caller may name; below it a structural cut leaves
// too little to be worth a call.
export const TOOLS_V1_MIN_CHARS = 4000;
export const TOOLS_V1_MAX_CHARS = MCP_RESULT_MAX_CHARS;
const VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,63}$/;

export type ToolsV1Invoke = (name: string, input: JsonRecord) => Promise<unknown>;

export interface ToolsV1Caller {
  account: string;
  client: string;
  entitlements: string[];
}

export interface ToolsV1Response {
  statusCode: number;
  payload: JsonRecord;
  // For the request log, never the payload.
  log: JsonRecord;
}

function record(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function refusal(statusCode: number, code: string, message: string, log: JsonRecord = {}): ToolsV1Response {
  return { statusCode, payload: { error: { code, message } }, log: { outcome: 'refused', reason: code, ...log } };
}

export function toolsV1Declarations() {
  return mcpToolDeclarations(MCP_LAUNCH_TOOLS);
}

/** A stable digest of the declared surface: it changes exactly when a tool's declaration does. */
export function toolsV1Fingerprint(tools = toolsV1Declarations()) {
  return crypto.createHash('sha256').update(JSON.stringify(tools)).digest('hex').slice(0, 16);
}

/** Who is calling, as the MCP names them: for the log, never for a decision. */
export function toolsV1Caller(value: unknown): ToolsV1Caller {
  const caller = record(value);
  const text = (field: unknown, max: number) => (typeof field === 'string' ? field.trim().slice(0, max) : '');
  const entitlements = Array.isArray(caller.entitlements)
    ? caller.entitlements.filter((item): item is string => typeof item === 'string').map((item) => item.slice(0, 40))
    : [];
  return {
    account: text(caller.account, 80),
    client: text(caller.client, 120),
    entitlements: entitlements.slice(0, 8)
  };
}

export function toolsV1List(): ToolsV1Response {
  const tools = toolsV1Declarations();
  return {
    statusCode: 200,
    payload: {
      contract: TOOLS_V1_CONTRACT,
      tools,
      retired_tools: RETIRED_TOOLS,
      fingerprint: toolsV1Fingerprint(tools),
      librarian_version: serverVersion()
    },
    log: { outcome: 'ok', tool_count: tools.length }
  };
}

export async function toolsV1Call(body: JsonRecord, invoke: ToolsV1Invoke): Promise<ToolsV1Response> {
  const name = typeof body.name === 'string' ? body.name : '';
  const caller = toolsV1Caller(body.caller);
  const callerLog = {
    tool_name: name.slice(0, 60),
    caller_account: caller.account,
    caller_client: caller.client,
    caller_entitlements: caller.entitlements
  };
  if (!caller.account) return refusal(400, 'bad_request', 'caller.account is required.', callerLog);
  const render = record(body.render);
  let maxChars = TOOLS_V1_MAX_CHARS;
  if (render.max_chars !== undefined) {
    const requested = Number(render.max_chars);
    if (!Number.isInteger(requested) || requested < TOOLS_V1_MIN_CHARS || requested > TOOLS_V1_MAX_CHARS) {
      return refusal(
        400,
        'bad_request',
        `render.max_chars must be an integer from ${TOOLS_V1_MIN_CHARS} to ${TOOLS_V1_MAX_CHARS}.`,
        callerLog
      );
    }
    maxChars = requested;
  }
  let version = serverVersion();
  if (render.server_version !== undefined) {
    if (typeof render.server_version !== 'string' || !VERSION_PATTERN.test(render.server_version)) {
      return refusal(400, 'bad_request', 'render.server_version must be a version string.', callerLog);
    }
    version = render.server_version;
  }
  const options = { maxChars, version };
  if (!MCP_LAUNCH_TOOLS.includes(name)) {
    const retired = RETIRED_TOOLS[name];
    return refusal(
      404,
      'unknown_tool',
      retired || `Unknown tool: ${name || '(none)'}. Call action list for the tools.`,
      callerLog
    );
  }
  const args = body.arguments === undefined ? {} : body.arguments;
  const problems = validateToolArguments(name, args);
  const base = { librarian_version: serverVersion() };
  if (problems.length) {
    const refused = invalidArgumentsResult(name, problems, options);
    return {
      statusCode: 200,
      payload: {
        outcome: 'invalid_arguments',
        is_error: true,
        truncated: refused.truncated,
        text: refused.text,
        ...base
      },
      log: { ...callerLog, outcome: 'invalid_arguments' }
    };
  }
  const started = performance.now();
  try {
    const invoked = await invoke(name, record(args));
    const { text, truncated, isError, structured } = renderToolCallResult(name, invoked, options);
    const outcome = isError ? 'tool_error' : 'ok';
    return {
      statusCode: 200,
      payload: { outcome, is_error: isError, truncated, text, ...(structured ? { structured } : {}), ...base },
      log: {
        ...callerLog,
        outcome,
        truncated,
        result_chars: text.length,
        max_chars: maxChars,
        tool_ms: Math.round(performance.now() - started)
      }
    };
  } catch (error) {
    const failed = toolFailureResult(name, error, options);
    return {
      statusCode: 200,
      payload: { outcome: 'failed', is_error: true, truncated: failed.truncated, text: failed.text, ...base },
      log: {
        ...callerLog,
        outcome: 'failed',
        error_type: error instanceof Error ? error.constructor.name : 'error',
        tool_ms: Math.round(performance.now() - started)
      }
    };
  }
}

/** The whole contract: one body in, one response out. */
export async function handleToolsV1(body: JsonRecord, invoke: ToolsV1Invoke): Promise<ToolsV1Response> {
  const action = typeof body.action === 'string' ? body.action : '';
  if (action === 'list') return toolsV1List();
  if (action === 'call') return toolsV1Call(body, invoke);
  return refusal(400, 'bad_request', 'action must be list or call.');
}
