import crypto from 'node:crypto';
import { GetItemCommand, PutItemCommand } from '@aws-sdk/client-dynamodb';
import type Anthropic from '@anthropic-ai/sdk';
import { once } from 'node:events';
import type { Writable } from 'node:stream';
import type { LibrarianHttpEvent } from '../shared/http.mjs';
import { agentModel, dynamodb, fastModel, premiumModel, rerankModel } from '../shared/aws-clients.mjs';
import { buildInfo } from '../shared/build-info.mjs';
import {
  CACHE_BREAKPOINT,
  agentInferenceConfig,
  anthropic,
  anthropicTools,
  oneShotInferenceConfig,
  oneShotText,
  streamMessage
} from '../shared/anthropic.mjs';
import { sanitizeAnswerProse } from '../shared/answer-sanitizer.mjs';
import {
  TOOL_TRACE_SCHEMA_VERSION,
  accumulateUsage,
  emptyUsageTotals,
  summarizeToolEvidence
} from '../shared/tool-evidence.mjs';
import { promptFingerprint } from '../shared/prompts.mjs';
import { generateWelcomeSet } from '../shared/archive-experience.mjs';
import { readReaderWelcomeSet, refreshReaderWelcomeSet, welcomeSetFresh } from '../shared/welcome-store.mjs';
import {
  ARCHIVE_TOOLS,
  availableToolSpecs,
  collectToolCitations,
  weeklyIssueCatalog
} from '../shared/archive-tools.mjs';
import {
  conversationContext,
  extractPreferredNameFromMessage,
  normalizeUserProfile,
  readerContextPrompt,
  sanitizeHistory,
  tokenEntitlements
} from '../shared/chat-context.mjs';
import { evidencedIssueNumbers, prioritizeCitationsForAnswer } from '../shared/citations.mjs';
import type { Citation } from '../shared/citations.mjs';
import { normalizeScope, scopePromptLine } from '../shared/scope.mjs';
import {
  compactSource,
  keywordIndexProbe,
  loadedEmbeddingModel,
  retrievalFilterError,
  retrieve
} from '../shared/retrieval.mjs';
import { loadSharedConversationSnapshot, sharedSnapshotHistory } from '../shared/share-store.mjs';
import { normalizeFeedbackReaction, validFeedbackRequestId } from '../shared/feedback.mjs';
import {
  PREFLIGHT_SYSTEM_PROMPT,
  normalizePreflightDecision,
  parsePreflightJson,
  passThroughPreflight
} from '../shared/prompt-preflight.mjs';
import { errorFields, truthyEnv } from '../shared/logging.mjs';
import { checkRateLimit } from '../shared/rate-limit.mjs';
import {
  chatDailyQuota,
  consumeDailyQuota,
  consumeDailyQuotaStrict,
  refundDailyQuota,
  guestDailyQuota,
  guestGlobalDailyQuota,
  mcpDailyQuota,
  quotaMaxForEntitlements,
  recordDailyUsage,
  webToolsDailyQuota
} from '../shared/quota.mjs';
import {
  MCP_RESULT_MAX_CHARS,
  VIEW_PHOTO_TOOL,
  WEB_TOOLS,
  handleMcpMessage,
  mcpToolDeclarations,
  invalidArgumentsRecord,
  invalidArgumentsResult,
  renderToolCallResult,
  toolErrorRecord,
  toolFailureResult,
  validateToolArguments,
  serverVersion
} from '../shared/mcp.mjs';
import { recordMcpToolCall } from '../shared/mcp-audit-store.mjs';
import { touchMcpConnection } from '../shared/mcp-connections.mjs';
import { fetchPhotos, imageMediaType } from '../shared/photo-view.mjs';
import { validateAccessToken } from '../shared/oauth-store.mjs';
import { clientSourceIp, forwardingShape, methodAndPath, normalizeHeaders, parseBody } from '../shared/http.mjs';
import { agentSystemPrompt, agentUserPrompt, toolTitle } from '../shared/prompts.mjs';
import { extractBearer, verifyToken } from '../shared/session.mjs';
import { guestOriginOk, resolveSessionToken } from '../shared/web-session.mjs';
import { sessionAllowedForThingyProfile } from '../shared/profile-deletion.mjs';
import { getUserMemory, recordUserPreferredName, recordUserTurn } from '../shared/user-memory.mjs';
import { validConversationId } from '../shared/user-conversations.mjs';
import {
  getUserConversationMetadata,
  loadUserConversationHistory,
  recordUserConversationFeedback,
  recordUserConversationTurn
} from '../shared/conversation-store.mjs';
import {
  canUseConversationMode,
  chatModelForReader,
  conversationModeDefinition,
  conversationModePrompt,
  normalizeConversationMode,
  isOwnerSubscriberHash
} from '../shared/conversation-modes.mjs';
import { LIBRARIAN_CONTRACT_VERSION, supportsRequestedContract } from '../shared/librarian-contract.mjs';
import { loadRuntimeSecrets } from '../shared/runtime-secrets.mjs';
import { handleToolsV1 } from '../shared/tools-v1.mjs';

const DEFAULT_MAX_TOOL_TURNS = 7;
const DEFAULT_CHAT_SLOW_NOTICE_MS = 75000;
const DEFAULT_CHAT_DEADLINE_MS = 180000;
const RATE_LIMIT_MAX = 20;

type JsonRecord = Record<string, unknown>;
type Claims = Record<string, unknown>;
type ChatHistory = Parameters<typeof conversationContext>[0];
type ResponseStream = Writable & {
  start?: (status: number, headers: Record<string, string>) => void;
  signal?: AbortSignal;
};
type PreflightDecision = ReturnType<typeof normalizePreflightDecision>;

interface AgentStreamOptions {
  scope?: unknown;
  mode?: unknown;
  readerContext?: unknown;
  preflight?: PreflightDecision | null;
  deadlineExceeded?: () => boolean;
  subscriberHash?: string;
  requestId?: string;
  conversationId?: string;
  // Restrict the agent to this tool subset (guest chat runs on WEB_TOOLS -
  // no outbound-network tools). Omitted = the full registry.
  toolNames?: readonly string[];
  // Model override: supporters and the owner route to the premium model.
  // Omitted = the fleet default.
  model?: string;
}

interface ToolTrace extends JsonRecord {
  calls: Array<Record<string, unknown>>;
}

function objectValue(value: unknown): JsonRecord {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as JsonRecord) : {};
}

function errorName(error: unknown) {
  return error instanceof Error ? error.constructor.name : 'Error';
}

function logEvent(level: string, message: string, fields: JsonRecord = {}) {
  console.log(
    JSON.stringify({
      level,
      message,
      service: 'weekly-thing-librarian-stream',
      timestamp: Math.floor(Date.now() / 1000),
      ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined && value !== null))
    })
  );
}

function privacyGuardAnswer(question: unknown) {
  const text = String(question || '').toLowerCase();
  const blockedPatterns = [
    /\b(home|street|personal)\s+address\b/,
    /\b(phone|cell|mobile)\s+(number|#)\b/,
    /\bwhere\s+does\s+jamie\s+live\b/,
    /\bwhat\s+city\s+does\s+jamie\s+live\s+in\b/,
    /\bwhere\s+is\s+jamie'?s\s+(home|house|residence)\b/,
    /\bjamie'?s\s+(home|house|residence)\s+(address|location)\b/
  ];
  if (!blockedPatterns.some((pattern) => pattern.test(text))) return '';
  return "I can't help find Jamie's private home address or phone number - that stays off the shelves, even when the archive brushes past it. For contact, use the public links Jamie publishes on thingelstad.com or reply to the newsletter.";
}

function privacyPreflight(question: unknown) {
  const answer = privacyGuardAnswer(question);
  if (!answer) return null;
  return normalizePreflightDecision(
    {
      action: 'direct',
      category: 'privacy_refusal',
      direct_answer: answer,
      rationale: 'Deterministic privacy guard matched an explicit private-address or phone-number request.'
    },
    question
  );
}

export function retrieveSecretOk(body: JsonRecord) {
  const expectedSecrets = [
    process.env.LIBRARIAN_RETRIEVE_SECRET,
    // A generated, harness-only credential. Keep the long-lived WT Builder
    // credential stable while allowing the production golden to authenticate
    // through Secrets Manager without exposing either value to operators.
    process.env.LIBRARIAN_GOLDEN_RETRIEVE_SECRET
  ].filter((value): value is string => Boolean(value));
  if (!expectedSecrets.length) return null;
  // Keep bridge_secret as a request-body alias so existing /retrieve clients
  // remain compatible while the deployment credential gets a neutral name.
  const suppliedBuf = Buffer.from(String(body.retrieve_secret || body.bridge_secret || ''), 'utf8');
  return expectedSecrets.some((expected) => {
    const expectedBuf = Buffer.from(expected, 'utf8');
    return expectedBuf.length === suppliedBuf.length && crypto.timingSafeEqual(expectedBuf, suppliedBuf);
  });
}

async function updateUserMemoryAfterTurn(subscriberHash: string, preferredName: unknown) {
  await recordUserTurn(subscriberHash, { preferredName });
}

// Post-answer welcome refresh (contract 4.10): runs AFTER the done event
// ships, so the reader never waits on it; the 10-minute throttle inside
// refreshReaderWelcomeSet keeps long conversations from regenerating every
// turn. Failures are logged and swallowed - welcome furniture must never
// mark a successful answer as failed.
async function refreshWelcomeSetAfterTurn(subscriberHash: string) {
  try {
    await refreshReaderWelcomeSet({ subscriberHash });
  } catch (error) {
    logEvent('warning', 'welcome_set_refresh_failed', { error_type: errorName(error) });
  }
}

async function recordFeedback({
  subscriberHash,
  requestId,
  reaction,
  comment
}: {
  subscriberHash: string;
  requestId: unknown;
  reaction: unknown;
  comment: unknown;
}) {
  const tableName = process.env.TABLE_NAME;
  const validRequestId = validFeedbackRequestId(requestId);
  const validReaction = normalizeFeedbackReaction(reaction);
  const feedbackComment = String(comment || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 1000);
  if (!tableName) return { statusCode: 500, payload: { error: 'Thingy feedback is unavailable right now.' } };
  if (!validRequestId || !validReaction) {
    return { statusCode: 400, payload: { error: 'Feedback requires a valid request_id and reaction.' } };
  }

  // Rate-limited like every other authenticated surface: a feedback miss
  // pages a filtered Query over the caller's whole turn partition, so
  // unmetered random request_ids were free RCU amplification (audit F3).
  if (!(await checkRateLimit(`feedback#${subscriberHash}`))) {
    return { statusCode: 429, payload: { error: 'Feedback is moving too fast; give it a moment.' } };
  }
  const feedbackAt = new Date().toISOString();
  try {
    const result = await recordUserConversationFeedback({
      dynamodb,
      tableName,
      subscriberHash,
      requestId: validRequestId,
      reaction: validReaction,
      comment: feedbackComment,
      feedbackAt,
      logEvent
    });
    if (!result.found) {
      return {
        statusCode: 404,
        payload: { error: 'Conversation not found for feedback.', request_id: validRequestId }
      };
    }
    logEvent('info', 'feedback_recorded', {
      subscriber_hash: subscriberHash,
      request_id: validRequestId,
      reaction: validReaction,
      has_comment: Boolean(feedbackComment)
    });
    return {
      statusCode: 200,
      payload: { ok: true, request_id: validRequestId, reaction: validReaction, has_comment: Boolean(feedbackComment) }
    };
  } catch (error) {
    logEvent('warning', 'feedback_record_failed', { request_id: validRequestId, error_type: errorName(error) });
    return {
      statusCode: 500,
      payload: { error: 'Thingy could not save feedback right now.', request_id: validRequestId }
    };
  }
}

async function resolveRequestedConversationMode({
  body,
  payload,
  subscriberHash,
  conversationId
}: {
  body: JsonRecord;
  payload: Claims;
  subscriberHash: string;
  conversationId: string;
}) {
  const entitlements = tokenEntitlements(payload);
  const existing = conversationId
    ? await getUserConversationMetadata({
        dynamodb,
        tableName: process.env.TABLE_NAME,
        subscriberHash,
        conversationId
      })
    : null;
  const mode = existing?.mode || normalizeConversationMode(body.mode);
  if (!canUseConversationMode(mode, entitlements)) {
    return { ok: false, mode, entitlements, error: 'That Thingy mode is not available for this account.' };
  }
  return { ok: true, mode, entitlements, conversation: existing };
}

async function writeSse(stream: ResponseStream, event: string, data: unknown) {
  if (stream.destroyed || stream.writableEnded) return;
  if (!stream.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
    await once(stream, 'drain', { signal: stream.signal });
}

function activityCommentaryText(value: unknown) {
  return String(value || '')
    .replace(/\s+/g, ' ')
    .replace(/([.!?])(?=\S)/g, '$1 ')
    .trim();
}

function shortToolValue(value: unknown, max = 80) {
  const text = String(value || '')
    .trim()
    .replace(/\s+/g, ' ');
  return text.length <= max ? text : `${text.slice(0, max - 1).trim()}…`;
}

function quotedToolValue(value: unknown) {
  const text = shortToolValue(value);
  return text ? `“${text}”` : '';
}

function toolActivityCommentary(name: string, input: unknown = {}) {
  const value = objectValue(input);
  const query = quotedToolValue(value.query || value.phrase || value.topic || value.theme || value.domain);
  switch (name) {
    case 'search_faq':
      return query ? `Checking the FAQ for ${query}.` : 'Checking the public FAQ first.';
    case 'search_archive':
      return query ? `Searching archive text for ${query}.` : 'Searching the active archive sources.';
    case 'quote_search':
      return query ? `Looking for the exact phrase ${query}.` : 'Looking for exact wording in the archive.';
    case 'get_source':
      return value.id ? 'Opening a promising source for fuller context.' : 'Opening it up for a closer look.';
    case 'find_links':
      return query ? `Tracing link metadata around ${query}.` : 'Tracing link and domain metadata.';
    case 'corpus_stats':
      return 'Counting up the archive.';
    case 'latest_content':
      return 'Checking the freshest indexed sources.';
    case 'list_content':
      return 'Pulling the exact list.';
    case 'list_topics':
      return 'Browsing the topic catalogue.';
    case 'archive_lens':
      return query ? `Mapping ${query} across time and source types.` : 'Mapping the theme across the archive.';
    case 'compare_eras':
      return query ? `Setting two eras of ${query} side by side.` : 'Setting two eras side by side.';
    case 'on_this_day':
      return 'Flipping back through this date in earlier years.';
    case 'source_neighborhood':
      return 'Looking at what connects to this.';
    case 'archive_gems':
      return query ? `Looking for a surprising archive gem around ${query}.` : 'Looking for a surprising archive gem.';
    case 'find_evidence':
      return 'Checking the draft against archive evidence.';
    case 'media_search':
      return query ? `Looking through the photos for ${query}.` : 'Looking through the archive photos.';
    case 'view_photo':
      return 'Taking a closer look at the photos.';
    case 'currently_history':
      return 'Checking what Jamie was reading, playing and watching.';
    case 'top_references':
      return 'Tallying who Jamie links to most.';
    default:
      return 'Narrowing it down...';
  }
}

function chatSlowNoticeMs() {
  const value = Number(process.env.CHAT_SLOW_NOTICE_MS || DEFAULT_CHAT_SLOW_NOTICE_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_CHAT_SLOW_NOTICE_MS;
}

function chatDeadlineMs() {
  const value = Number(process.env.CHAT_DEADLINE_MS || DEFAULT_CHAT_DEADLINE_MS);
  return Number.isFinite(value) && value > 0 ? value : DEFAULT_CHAT_DEADLINE_MS;
}

// Preflight runs before every chat turn, so a thinking model gets low effort:
// a classification with a short JSON answer. 4000 leaves room for the
// thinking on top of the old 650-token text budget.
function preflightInferenceConfig() {
  return oneShotInferenceConfig(fastModel(), {
    maxTokens: 650,
    thinkingMaxTokens: 4000,
    maxTokensEnv: 'BEDROCK_PREFLIGHT_MAX_TOKENS',
    temperature: 0,
    temperatureEnv: 'BEDROCK_PREFLIGHT_TEMPERATURE',
    effort: 'low'
  });
}

function preflightUserPrompt(
  question: unknown,
  scope: unknown,
  history: ChatHistory,
  context: { mode?: unknown; readerContext?: unknown } = {}
) {
  return [
    `Active source scope: ${normalizeScope(scope)}`,
    `Conversation mode: ${conversationModeDefinition(context.mode).label}`,
    `Recent conversation turns available to the main agent: ${Array.isArray(history) ? history.length : 0}`,
    '',
    'Conversation so far:',
    conversationContext(Array.isArray(history) ? history : []),
    '',
    'Reader context available to the main agent:',
    context.readerContext || 'No reader-local context supplied.',
    '',
    'Reader prompt:',
    String(question || '').trim()
  ].join('\n');
}

async function evaluatePromptPreflight(
  question: string,
  scope: unknown,
  history: ChatHistory = [],
  context: { mode?: unknown; readerContext?: unknown } = {}
) {
  const hardPrivacy = privacyPreflight(question);
  if (hardPrivacy) return hardPrivacy;
  if (!truthyEnv('LIBRARIAN_PREFLIGHT_ENABLED', '1')) {
    return passThroughPreflight(question, 'Preflight evaluator disabled; passed through.');
  }
  const start = performance.now();
  try {
    const response = await anthropic().messages.create({
      model: fastModel(),
      system: PREFLIGHT_SYSTEM_PROMPT,
      messages: [{ role: 'user', content: preflightUserPrompt(question, scope, history, context) }],
      ...preflightInferenceConfig()
    });
    const text = oneShotText(response, { call: 'preflight', model: fastModel(), log: logEvent });
    const parsed = parsePreflightJson(text);
    const preflight = normalizePreflightDecision(parsed || {}, question);
    // Model usage rides along so preflight-direct turns can persist real
    // token metrics; preflightDynamoItem allow-lists fields, so this never
    // reaches storage through the preflight record itself.
    (preflight as JsonRecord).usage = response.usage;
    logEvent('info', 'prompt_preflight_completed', {
      action: preflight.action,
      category: preflight.category,
      mode: normalizeConversationMode(context.mode),
      duration_ms: Math.round(performance.now() - start),
      output_tokens: response.usage?.output_tokens
    });
    return preflight;
  } catch (error) {
    logEvent('warning', 'prompt_preflight_failed', { error_type: errorName(error) });
    return passThroughPreflight(question);
  }
}

function agentQuestionForPreflight(question: string, preflight: PreflightDecision | null | undefined) {
  if (!preflight || preflight.action !== 'rewrite') return question;
  const parts = ['Original reader prompt:', question, '', 'Preflight evaluator rewrite:', preflight.rewritten_question];
  if (preflight.answer_guidance) {
    parts.push('', 'Evaluator guidance:', preflight.answer_guidance);
  }
  parts.push(
    '',
    'Answer the reader by honoring the original prompt through the archive-shaped rewrite. Do not mention the preflight evaluator.'
  );
  return parts.join('\n');
}

const AGENT_SYSTEM_PROMPT = agentSystemPrompt();

// The deployed artifact identity, from the CloudFormation StreamCodeKey the
// deploy script already stamps (code/chat-lambda/<upload-ts>.zip). This is
// the smallest existing seam that uniquely names a deployed revision.
function sourceRevision() {
  const key = String(process.env.LIBRARIAN_SOURCE_REVISION || '');
  return key.replace(/^code\//, '').replace(/\.zip$/, '') || 'unknown';
}

// Every persisted trace - agent loop, preflight-direct, deadline fallback -
// carries the same version stamps so the evaluator can attribute any turn
// to a prompt set and deployed revision.
function stampedToolTrace(): ToolTrace {
  return {
    calls: [],
    schema_version: TOOL_TRACE_SCHEMA_VERSION,
    prompt_fingerprint: promptFingerprint(),
    source_revision: sourceRevision()
  };
}

function compactTraceValue(value: unknown, maxChars = 1200) {
  if (value == null) return value;
  if (typeof value === 'string') return value.slice(0, maxChars);
  try {
    const json = JSON.stringify(value);
    if (json.length <= maxChars) return value;
    return { compacted: true, chars: json.length, preview: json.slice(0, maxChars) };
  } catch {
    return { compacted: true };
  }
}

// A copy of the message with a cache breakpoint on its last block. The
// stored history stays unmarked, so only the newest message carries one.
// Moving a breakpoint is not an edit to the history, so it never invalidates
// the thinking blocks the 5.5 models check against what came before them.
function withCacheBreakpoint(entry: Anthropic.Beta.BetaMessageParam): Anthropic.Beta.BetaMessageParam {
  if (typeof entry.content === 'string') {
    return { ...entry, content: [{ type: 'text', text: entry.content, cache_control: CACHE_BREAKPOINT }] };
  }
  const content = [...entry.content];
  const last = content.at(-1);
  if (last) content[content.length - 1] = { ...last, cache_control: CACHE_BREAKPOINT } as typeof last;
  return { ...entry, content };
}

async function streamAgentAnswer(
  question: string,
  history: ChatHistory,
  responseStream: ResponseStream,
  options: AgentStreamOptions = {}
) {
  const start = performance.now();
  const scope = normalizeScope(options.scope);
  const mode = normalizeConversationMode(options.mode);
  const modelId = String(options.model || agentModel());
  const readerContext = String(options.readerContext || '').trim();
  const agentQuestion = agentQuestionForPreflight(question, options.preflight);
  const shouldStopWriting = () =>
    responseStream.destroyed || Boolean(responseStream.signal?.aborted || options.deadlineExceeded?.());
  // Append-only within the turn: the assistant content goes back exactly as
  // it arrived, thinking blocks included, because the 5.5 models reject a
  // thinking block whose earlier conversation has changed.
  const messages: Anthropic.Beta.BetaMessageParam[] = [
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: agentUserPrompt({
            conversation_context: conversationContext(history),
            reader_context: readerContext || 'No reader-local context supplied.',
            question: agentQuestion
          })
        }
      ]
    }
  ];
  const toolResults: JsonRecord[] = [];
  const toolTrace: ToolTrace = stampedToolTrace();
  let answer = '';
  // Usage accumulates across EVERY model turn of the loop - a 7-turn
  // research run previously recorded only the final call's tokens.
  const usageTotals = emptyUsageTotals();
  let stopReason = '';
  const maxTurns = Number(process.env.MAX_TOOL_TURNS || DEFAULT_MAX_TOOL_TURNS);
  const turnLimit = maxTurns;
  type ToolHandler = (input?: JsonRecord, context?: JsonRecord) => unknown | Promise<unknown>;
  const toolHandlers = ARCHIVE_TOOLS as Record<string, ToolHandler>;
  const allowedToolNames = Array.isArray(options.toolNames) ? new Set(options.toolNames.map(String)) : null;
  const activeTools = anthropicTools(
    (availableToolSpecs() as Array<{ toolSpec?: { name?: string } }>).filter(
      (tool) => !tool.toolSpec || !allowedToolNames || allowedToolNames.has(String(tool.toolSpec.name || ''))
    )
  );
  // The static system prompt is cached; per-request blocks go after the
  // breakpoint so they don't bust the static prompt's prefix cache.
  const systemBlocks: Anthropic.Beta.BetaTextBlockParam[] = [
    { type: 'text', text: AGENT_SYSTEM_PROMPT, cache_control: CACHE_BREAKPOINT }
  ];
  // Active scope varies per request, so it goes after the breakpoint as its
  // own block — it tells the agent which corpus it may speak from without
  // busting the static prompt's prefix cache.
  systemBlocks.push({ type: 'text', text: scopePromptLine(scope) });
  systemBlocks.push({ type: 'text', text: conversationModePrompt(mode) });
  if (allowedToolNames && !allowedToolNames.has('fetch_page')) {
    systemBlocks.push({
      type: 'text',
      text: 'fetch_page (reads a page on Jamie\u2019s own sites live) is NOT bound in this session. If the reader shares a link, say plainly that you cannot open pages here and offer the closest archive angle.'
    });
  }
  for (let turn = 0; turn <= turnLimit; turn += 1) {
    // The reader disconnected at the client deadline - stop the work, not
    // just the writes, or the loop burns model turns nobody will see.
    if (shouldStopWriting()) break;
    const streamAnswerDeltas = toolResults.length > 0;
    // A rolling breakpoint on the newest message's last block caches the
    // whole growing prefix (system prompt + conversation + tool results)
    // between loop turns and between conversation turns - without it every
    // model call re-paid for the full history.
    const messagesForRequest = messages.map((entry, index) =>
      index === messages.length - 1 ? withCacheBreakpoint(entry) : entry
    );
    const result = await streamMessage(
      {
        model: modelId,
        system: systemBlocks,
        messages: messagesForRequest,
        tools: activeTools,
        ...agentInferenceConfig(modelId)
      },
      {
        signal: responseStream.signal,
        onTextDelta: streamAnswerDeltas
          ? async (delta) => {
              if (shouldStopWriting()) return;
              await writeSse(responseStream, 'answer_delta', { delta });
            }
          : undefined
      }
    );
    const message = result.message;
    accumulateUsage(usageTotals, result.usage);
    stopReason = result.stopReason || stopReason;
    messages.push({ role: 'assistant', content: message.content });
    const toolUses = message.content.filter(
      (block): block is Anthropic.Beta.BetaToolUseBlock => block.type === 'tool_use'
    );
    // A refusal can stop a tool_use block mid-input: never run that turn's
    // tools. Whatever text came before it is the answer; with none, the
    // fallback below speaks.
    if (!toolUses.length || stopReason === 'refusal') {
      answer = result.text;
      break;
    }
    // This turn's narration already streamed as answer deltas; without a
    // break the next turn's text glues straight onto its last sentence
    // ("...for RSS content.Great - WT48 has..."). Close the paragraph.
    if (streamAnswerDeltas && result.narration && !shouldStopWriting()) {
      await writeSse(responseStream, 'answer_delta', { delta: '\n\n' });
    }
    // When the interstitial prose just streamed into the ANSWER as
    // deltas, repeating it as activity-row commentary shows the same
    // sentences twice (observed in production). Commentary only labels
    // the rows when the text did not reach the answer body.
    // On the 5.5 models most of that prose arrives as progress notes
    // (thinking blocks), so narration carries both.
    const commentary = streamAnswerDeltas && result.narration ? '' : activityCommentaryText(result.narration);
    const resultBlocks: Anthropic.Beta.BetaToolResultBlockParam[] = [];
    for (const [index, toolUse] of toolUses.entries()) {
      const toolName = String(toolUse.name || 'unknown_tool');
      const toolUseId = String(toolUse.id || '');
      const toolInput = objectValue(toolUse.input);
      const toolNote = toolActivityCommentary(toolName, toolInput);
      const visibleNote = [index === 0 ? commentary : '', toolNote].filter(Boolean).join(' ');
      if (!shouldStopWriting()) {
        await writeSse(responseStream, 'status', {
          kind: 'tool',
          tool_name: toolName,
          message: `Checking ${toolTitle(toolName)}...`,
          commentary: visibleNote
        });
      }
      const handler = allowedToolNames && !allowedToolNames.has(toolName) ? undefined : toolHandlers[toolName];
      // Same door rule as /mcp and /tools: an argument the schema does not
      // declare, or a value it refuses, is an error that names the problem -
      // never silently dropped by the handler.
      const viewPhotoBound =
        toolName === VIEW_PHOTO_TOOL && (!allowedToolNames || allowedToolNames.has(VIEW_PHOTO_TOOL));
      const argumentProblems = handler || viewPhotoBound ? validateToolArguments(toolName, toolInput) : [];
      let result: JsonRecord;
      // Thingy's eyes: view_photo hands the model real image blocks so the
      // model SEES the photos; the trace, citations, and DynamoDB get the
      // metadata summary only - base64 never enters evidence.
      let imageBlocks: Anthropic.Beta.BetaImageBlockParam[] = [];
      const toolStart = performance.now();
      let ok = true;
      try {
        if (argumentProblems.length) {
          result = invalidArgumentsRecord(toolName, argumentProblems);
        } else if (viewPhotoBound) {
          const { photos, refused } = await fetchPhotos(toolInput.image_urls);
          result = photos.length
            ? { shown: photos.map(({ url, bytes, mimeType }) => ({ url, bytes, mime_type: mimeType })), refused }
            : { error: 'No photos could be viewed.', refused };
          imageBlocks = photos.map((photo) => ({
            type: 'image' as const,
            source: { type: 'base64' as const, media_type: imageMediaType(photo.mimeType), data: photo.dataBase64 }
          }));
        } else {
          result = handler
            ? objectValue(await handler(toolInput, { scope, subscriberHash: options.subscriberHash }))
            : {
                error: `Unknown tool: ${toolName}`,
                code: 'bad_request',
                next: 'Call only the tools in your tool list.'
              };
        }
      } catch (error) {
        ok = false;
        logEvent(
          'error',
          'tool_call_failed',
          errorFields(error, {
            request_id: options.requestId,
            conversation_id: options.conversationId,
            tool_name: toolName
          })
        );
        result = { error: `${toolName} failed: ${errorName(error)}`, code: 'internal_error' };
        // Surface the failure as its own activity row (the client styles
        // ✗-prefixed lines in the error tone, like a failed command).
        if (!shouldStopWriting()) {
          await writeSse(responseStream, 'status', {
            kind: 'tool',
            tool_name: toolName,
            message: `${toolTitle(toolName)} didn't answer - trying another door.`
          });
        }
      }
      // An error carries its code and one next step, as on the MCP door.
      if (typeof result.error === 'string' && result.error) result = toolErrorRecord(result);
      toolTrace.calls.push({
        name: toolName,
        input: compactTraceValue(toolInput, 1000),
        ok: ok && !result.error,
        duration_ms: Math.round(performance.now() - toolStart),
        result: summarizeToolEvidence(result)
      });
      toolResults.push(result);
      resultBlocks.push({
        type: 'tool_result',
        tool_use_id: toolUseId,
        content: [...imageBlocks, { type: 'text', text: JSON.stringify(result) }]
      });
    }
    messages.push({
      role: 'user',
      content: resultBlocks
    });
  }
  if (!answer) {
    if (stopReason === 'tool_use') {
      stopReason = 'tool_use_exhausted';
      answer = [
        'I found real material for this, but I ran out of room to turn it into a solid answer.',
        'Ask again with a narrower angle - or point me at one source or time period and I will start there.'
      ].join(' ');
    } else {
      answer = "I couldn't get to a reliable answer on that one - the archive tools didn't give me enough to stand on.";
    }
  }
  const sanitizedAnswer = sanitizeAnswerProse(answer);
  answer = sanitizedAnswer;
  // max_tokens truncation was previously logged but invisible to readers -
  // the answer just stopped mid-sentence. Say so in the answer itself.
  if (stopReason === 'max_tokens' && answer) {
    answer = `${answer}\n\n*This answer hit its length limit - ask me to continue and I will pick up where it cut off.*`;
  }
  if (!shouldStopWriting()) await writeSse(responseStream, 'answer', { answer });
  const citations = prioritizeCitationsForAnswer(
    collectToolCitations(toolResults),
    answer,
    await weeklyIssueCatalog(),
    evidencedIssueNumbers(toolResults)
  );

  logEvent('info', 'agent_streamed', {
    request_id: options.requestId,
    conversation_id: options.conversationId,
    model: modelId,
    scope,
    mode,
    tool_turns: toolResults.length,
    citation_count: citations.length,
    duration_ms: Math.round(performance.now() - start),
    answer_chars: answer.length,
    bedrock_calls: usageTotals.bedrock_calls,
    input_tokens: usageTotals.input_tokens,
    output_tokens: usageTotals.output_tokens,
    total_tokens: usageTotals.total_tokens,
    cache_read_input_tokens: usageTotals.cache_read_input_tokens,
    cache_write_input_tokens: usageTotals.cache_write_input_tokens,
    stop_reason: stopReason,
    deadline_exceeded: shouldStopWriting()
  });
  return {
    answer,
    citations,
    toolTrace,
    metrics: {
      model: modelId,
      duration_ms: Math.round(performance.now() - start),
      bedrock_calls: usageTotals.bedrock_calls,
      input_tokens: usageTotals.input_tokens,
      output_tokens: usageTotals.output_tokens,
      total_tokens: usageTotals.total_tokens,
      cache_read_input_tokens: usageTotals.cache_read_input_tokens,
      cache_write_input_tokens: usageTotals.cache_write_input_tokens,
      stop_reason: stopReason
    }
  };
}

function preflightReceipt(preflight: unknown, start: number) {
  const usage = accumulateUsage(emptyUsageTotals(), (preflight as JsonRecord).usage);
  return {
    duration_ms: Math.round(performance.now() - start),
    total_tokens: usage.total_tokens,
    tool_steps: 0
  };
}

function turnReceipt(result: { metrics?: Record<string, unknown>; toolTrace?: { calls?: unknown[] } }) {
  const metrics = result.metrics || {};
  return {
    duration_ms: Number(metrics.duration_ms || 0),
    total_tokens: Number(metrics.total_tokens || 0),
    tool_steps: Array.isArray(result.toolTrace?.calls) ? result.toolTrace.calls.length : 0
  };
}
function streamFromResponse(responseStream: ResponseStream, _event: LibrarianHttpEvent, statusCode: number) {
  return responseWithHeaders(responseStream, {
    statusCode,
    headers: {
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'x-accel-buffering': 'no',
      'x-librarian-contract-version': LIBRARIAN_CONTRACT_VERSION
    }
  });
}

function jsonResponseStream(responseStream: ResponseStream, statusCode: number, headers: Record<string, string> = {}) {
  return responseWithHeaders(responseStream, {
    statusCode,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'x-librarian-contract-version': LIBRARIAN_CONTRACT_VERSION,
      ...headers
    }
  });
}

const MCP_RATE_LIMIT_MAX = 300;

// One audited archive-tool invoker for every external tool door (/mcp and
// /tools). Runs the registry handler, records the bounded audit row with the
// calling surface (and, for /mcp, the OAuth client), and logs the outcome;
// audit failures never fail the call.
function archiveToolInvoker({
  subscriberHash,
  requestId,
  surface,
  clientId,
  connectionId
}: {
  subscriberHash: string;
  requestId: string;
  surface: 'mcp' | 'web';
  clientId?: string;
  connectionId?: string;
}) {
  // auditAs names the row when a tool serves something other than a
  // tools/call: a resources/read is audited as resource:<kind>.
  return async (name: string, input: JsonRecord, auditAs?: string) => {
    const handler = (ARCHIVE_TOOLS as Record<string, (input?: JsonRecord, context?: JsonRecord) => unknown>)[name];
    if (!handler) throw new Error(`Unknown tool: ${name}`);
    const auditName = auditAs || name;
    const toolStart = performance.now();
    const audit = async (result: unknown, status: 'ok' | 'tool_error', resultChars: number, durationMs: number) => {
      try {
        await recordMcpToolCall({
          dynamodb,
          tableName: process.env.TABLE_NAME,
          subscriberHash,
          requestId,
          createdAt: new Date().toISOString(),
          toolName: auditName,
          arguments: input,
          result,
          status,
          durationMs,
          sourceRevision: process.env.LIBRARIAN_SOURCE_REVISION,
          resultChars,
          responseTruncated: resultChars > MCP_RESULT_MAX_CHARS,
          responseMaxChars: MCP_RESULT_MAX_CHARS,
          surface,
          clientId,
          connectionId,
          serverVersion: serverVersion()
        });
        if (connectionId) await touchMcpConnection(subscriberHash, connectionId);
      } catch (error) {
        logEvent('warning', 'mcp_tool_audit_failed', {
          request_id: requestId,
          tool_name: auditName,
          surface,
          error_type: errorName(error)
        });
      }
    };
    try {
      const toolResult = await handler(input, { scope: 'all', subscriberHash });
      const status = objectValue(toolResult).error ? 'tool_error' : 'ok';
      const durationMs = Math.round(performance.now() - toolStart);
      // Compact, as the doors serialise it.
      const resultChars = JSON.stringify(toolResult ?? null).length;
      await audit(toolResult, status, resultChars, durationMs);
      logEvent('info', 'mcp_tool_call_completed', {
        request_id: requestId,
        tool_name: auditName,
        surface,
        status,
        duration_ms: durationMs,
        response_truncated: resultChars > MCP_RESULT_MAX_CHARS
      });
      return toolResult;
    } catch (error) {
      const durationMs = Math.round(performance.now() - toolStart);
      await audit({ error: errorName(error) }, 'tool_error', 0, durationMs);
      logEvent('warning', 'mcp_tool_call_completed', {
        request_id: requestId,
        tool_name: auditName,
        surface,
        status: 'tool_error',
        duration_ms: durationMs,
        error_type: errorName(error)
      });
      throw error;
    }
  };
}

/**
 * view_photo for the MCP surface: fetch + allowlist live in photo-view.mts;
 * this wrapper audits like any other tool call - but the audit row carries
 * bytes and reasons, never the base64 (DynamoDB items are bounded and the
 * image itself is not evidence worth keeping).
 */
function viewPhotoInvoker({
  subscriberHash,
  requestId,
  clientId,
  connectionId
}: {
  subscriberHash: string;
  requestId: string;
  clientId: string;
  connectionId?: string;
}) {
  return async (urls: unknown) => {
    const toolStart = performance.now();
    const result = await fetchPhotos(urls);
    const durationMs = Math.round(performance.now() - toolStart);
    const auditResult = {
      shown: result.photos.map(({ url, bytes, mimeType }) => ({ url, bytes, mime_type: mimeType })),
      refused: result.refused
    };
    try {
      await recordMcpToolCall({
        dynamodb,
        tableName: process.env.TABLE_NAME,
        subscriberHash,
        requestId,
        createdAt: new Date().toISOString(),
        toolName: 'view_photo',
        arguments: { image_urls: urls },
        result: auditResult,
        status: result.photos.length ? 'ok' : 'tool_error',
        durationMs,
        sourceRevision: process.env.LIBRARIAN_SOURCE_REVISION,
        resultChars: JSON.stringify(auditResult).length,
        responseTruncated: false,
        responseMaxChars: MCP_RESULT_MAX_CHARS,
        surface: 'mcp',
        clientId,
        connectionId,
        serverVersion: serverVersion()
      });
      if (connectionId) await touchMcpConnection(subscriberHash, connectionId);
    } catch (error) {
      logEvent('warning', 'mcp_tool_audit_failed', {
        request_id: requestId,
        tool_name: 'view_photo',
        surface: 'mcp',
        error_type: errorName(error)
      });
    }
    logEvent('info', 'mcp_tool_call_completed', {
      request_id: requestId,
      tool_name: 'view_photo',
      surface: 'mcp',
      status: result.photos.length ? 'ok' : 'tool_error',
      duration_ms: durationMs,
      photos_shown: result.photos.length,
      photos_refused: result.refused.length,
      bytes_total: result.photos.reduce((n, photo) => n + photo.bytes, 0)
    });
    return result;
  };
}

// Browser-facing tool door for the WebMCP page module: same registry, same
// truncation, same audit pipeline as /mcp, but house-style JSON actions and
// web-session auth (cookie via the thingy distribution, or Bearer). Reached
// as /api/tools through the thingy CloudFront distribution.
const WEB_TOOLS_RATE_LIMIT_MAX = 120;

async function handleWebToolsRoute({
  event,
  responseStream,
  method,
  summary,
  start
}: {
  event: LibrarianHttpEvent;
  responseStream: ResponseStream;
  method: string;
  summary: JsonRecord;
  start: number;
}) {
  const finish = (statusCode: number, payload: unknown) => {
    const stream = jsonResponseStream(responseStream, statusCode, {});
    stream.write(JSON.stringify(payload));
    stream.end();
    logEvent('info', 'web_tools_request_completed', {
      ...summary,
      status_code: statusCode,
      duration_ms: Math.round(performance.now() - start)
    });
  };
  if (method !== 'POST') {
    finish(405, { error: 'Use POST for tool requests.' });
    return;
  }
  const body = parseBody(event);
  const payload = verifyToken(resolveSessionToken(event, body).token);
  if (!payload?.sub || !(await sessionAllowedForThingyProfile(payload))) {
    finish(401, { error: 'Please sign in at thingy.thingelstad.com to use the archive tools.' });
    return;
  }
  const subscriberHash = String(payload.sub);
  if (!(await checkRateLimit(`web_tools#${subscriberHash}`, WEB_TOOLS_RATE_LIMIT_MAX))) {
    finish(429, { error: 'Hourly tool-call limit reached. Please slow down and try again soon.' });
    return;
  }
  const action = String(body.action || 'list')
    .trim()
    .toLowerCase();
  if (action === 'list') {
    finish(200, { tools: mcpToolDeclarations(WEB_TOOLS), server_version: serverVersion() });
    return;
  }
  if (action !== 'call') {
    finish(400, { error: 'Unsupported tools action.' });
    return;
  }
  const name = String(body.tool || '');
  if (!WEB_TOOLS.includes(name)) {
    finish(400, { error: `Unknown tool: ${name}` });
    return;
  }
  // Same door rules as /mcp: malformed arguments are refused before any
  // quota is spent, and say what was wrong.
  const args = body.arguments === undefined ? {} : body.arguments;
  const problems = validateToolArguments(name, args);
  if (problems.length) {
    const refused = invalidArgumentsResult(name, problems);
    finish(200, {
      content: [{ type: 'text', text: refused.text }],
      is_error: true,
      truncated: false,
      server_version: serverVersion()
    });
    return;
  }
  const entitlements = tokenEntitlements(payload);
  const unlimited = isOwnerSubscriberHash(subscriberHash);
  const quota = unlimited
    ? { allowed: true, count: 0, max: 0 }
    : await consumeDailyQuota('web_tools', subscriberHash, quotaMaxForEntitlements(webToolsDailyQuota(), entitlements));
  if (!quota.allowed) {
    finish(429, {
      error: `Daily tool-call quota reached (${quota.max} per day). It resets at midnight UTC.`
    });
    return;
  }
  const invoke = archiveToolInvoker({
    subscriberHash,
    requestId: String(summary.request_id || ''),
    surface: 'web'
  });
  try {
    const invoked = await invoke(name, objectValue(args));
    const { text, truncated, isError } = renderToolCallResult(name, invoked);
    finish(200, {
      content: [{ type: 'text', text }],
      is_error: isError,
      truncated,
      server_version: serverVersion()
    });
  } catch (error) {
    finish(200, {
      content: [{ type: 'text', text: toolFailureResult(name, error).text }],
      is_error: true,
      truncated: false,
      server_version: serverVersion()
    });
  }
}

// MCP streamable HTTP endpoint in stateless single-response mode. Auth is a
// Librarian OAuth bearer token; the tool surface is the same ARCHIVE_TOOLS
// registry the /chat agent loop binds in-process.
async function handleMcpRoute({
  event,
  responseStream,
  method,
  summary,
  start
}: {
  event: LibrarianHttpEvent;
  responseStream: ResponseStream;
  method: string;
  summary: JsonRecord;
  start: number;
}) {
  const issuer = String(process.env.LIBRARIAN_OAUTH_ISSUER || 'https://librarian.thingelstad.com').replace(/\/$/, '');
  const wwwAuthenticate = `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource"`;
  const finish = (statusCode: number, payload: unknown, headers: Record<string, string> = {}) => {
    const stream = jsonResponseStream(responseStream, statusCode, headers);
    if (payload !== null) stream.write(JSON.stringify(payload));
    stream.end();
    logEvent('info', 'mcp_request_completed', {
      ...summary,
      status_code: statusCode,
      duration_ms: Math.round(performance.now() - start)
    });
  };
  if (method !== 'POST') {
    finish(405, { error: 'Use POST for MCP requests.' }, { allow: 'POST' });
    return;
  }
  const grant = await validateAccessToken(extractBearer(event));
  if (!grant) {
    finish(401, { error: 'A valid Librarian access token is required.' }, { 'www-authenticate': wwwAuthenticate });
    return;
  }
  if (
    !String(grant.scope || '')
      .split(/\s+/)
      .includes('archive:read')
  ) {
    finish(403, { error: 'This token does not carry the archive:read scope.' });
    return;
  }
  if (!(await checkRateLimit(`mcp#${grant.subscriberHash}`, MCP_RATE_LIMIT_MAX))) {
    finish(429, { error: 'MCP hourly rate limit reached. Please slow down.' });
    return;
  }
  let message: unknown;
  try {
    message = JSON.parse(
      String(event.body && event.isBase64Encoded ? Buffer.from(event.body, 'base64') : event.body || '')
    );
  } catch {
    finish(400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
    return;
  }
  const unlimited = isOwnerSubscriberHash(grant.subscriberHash);
  const result = await handleMcpMessage(message, {
    subscriberHash: grant.subscriberHash,
    entitlements: grant.entitlements,
    scope: grant.scope,
    spendQuota: async () => {
      if (unlimited) return { allowed: true, count: 0, max: 0 };
      return consumeDailyQuota(
        'mcp',
        grant.subscriberHash,
        quotaMaxForEntitlements(mcpDailyQuota(), grant.entitlements)
      );
    },
    invokeTool: archiveToolInvoker({
      subscriberHash: grant.subscriberHash,
      requestId: String(summary.request_id || ''),
      surface: 'mcp',
      clientId: grant.clientId,
      connectionId: grant.familyId
    }),
    viewPhoto: viewPhotoInvoker({
      subscriberHash: grant.subscriberHash,
      requestId: String(summary.request_id || ''),
      clientId: grant.clientId,
      connectionId: grant.familyId
    })
  });
  finish(result.statusCode, result.payload);
}

const GUEST_RATE_LIMIT_MAX = 10;

interface GuestChatContext {
  event: LibrarianHttpEvent;
  body: JsonRecord;
  stream: ResponseStream;
  requestId: string;
  start: number;
  rejectStream: (
    statusCode: number,
    reason: string,
    message: unknown,
    extra?: JsonRecord,
    logFields?: JsonRecord
  ) => void;
}

// Guest lane (Jamie's product call, 2026-09-01): a visitor can ask a few
// questions without signing in, so the archive links and shared
// conversations demo the real product. No conversation persistence, no
// memory, no profile, no email; history is client-supplied and sanitized;
// tools are WEB_TOOLS (archive-read only, no outbound network). Three
// stacked guards bound the unauthenticated model spend: the hourly IP
// rate limit, a per-visitor strict daily quota, and a global fail-closed
// circuit breaker. Kill switch: THINGY_GUEST_CHAT=off.
// Guest suggestion chips: one corpus-grounded set per UTC day, generated
// on first demand and cached in Dynamo, so guests get the same grounded
// first-tap moment at ~one model call per day instead of one per visitor.
const GUEST_SUGGESTIONS_TTL_SECONDS = 60 * 60 * 24 * 7;

async function loadOrGenerateGuestWelcomeSet(): Promise<{ suggestions: string[]; greeting_lines: string[] }> {
  const day = new Date().toISOString().slice(0, 10);
  const key = { pk: { S: 'guestsuggestions' }, sk: { S: 'current' } };
  try {
    const existing = await dynamodb.send(new GetItemCommand({ TableName: process.env.TABLE_NAME, Key: key }));
    // Rows written before 4.10 lack greeting_lines; treat them as a miss
    // so the day's set regenerates once with both halves.
    if (existing.Item?.day?.S === day && existing.Item.greeting_lines?.S) {
      const parse = (raw: string | undefined) => {
        const parsed: unknown = JSON.parse(raw || '[]');
        return Array.isArray(parsed) ? parsed.map((entry) => String(entry || '')).filter(Boolean) : [];
      };
      return {
        suggestions: parse(existing.Item.suggestions?.S),
        greeting_lines: parse(existing.Item.greeting_lines?.S)
      };
    }
  } catch (error) {
    logEvent('warning', 'guest_suggestions_read_failed', { error_type: errorName(error) });
  }
  let suggestions: string[] = [];
  let greetingLines: string[] = [];
  try {
    const grounding = await retrieve(
      'memorable stories, ideas, and recurring threads in the archive',
      6,
      {},
      {
        rerank: false
      }
    );
    const generated = await generateWelcomeSet({ conversations: [], scope: 'all', grounding });
    suggestions = generated.suggestions;
    greetingLines = generated.greeting_lines;
    await dynamodb.send(
      new PutItemCommand({
        TableName: process.env.TABLE_NAME,
        Item: {
          ...key,
          day: { S: day },
          suggestions: { S: JSON.stringify(suggestions) },
          greeting_lines: { S: JSON.stringify(greetingLines) },
          ttl: { N: String(Math.floor(Date.now() / 1000) + GUEST_SUGGESTIONS_TTL_SECONDS) }
        }
      })
    );
  } catch (error) {
    logEvent('warning', 'guest_suggestions_generate_failed', { error_type: errorName(error) });
  }
  return { suggestions, greeting_lines: greetingLines };
}

async function handleGuestWelcome({
  event,
  stream,
  requestId,
  rejectStream
}: {
  event: LibrarianHttpEvent;
  stream: Writable;
  requestId: string;
  rejectStream: (
    statusCode: number,
    reason: string,
    message: string,
    extra?: JsonRecord,
    logFields?: JsonRecord
  ) => void;
}) {
  if (String(process.env.THINGY_GUEST_CHAT || 'on').toLowerCase() === 'off') {
    await rejectStream(
      401,
      'session_invalid',
      'That needs a signed-in reader - sign in free at thingy.thingelstad.com.'
    );
    return;
  }
  // Same origin gate as guest chat: direct Function-URL callers can forge
  // X-Forwarded-For to mint unlimited fresh rate-limit identities, and on
  // cache-miss days each call runs a paid retrieval (audit F2).
  if (!guestOriginOk(event)) {
    await rejectStream(401, 'guest_origin_required', 'Please use thingy.thingelstad.com to ask Thingy as a guest.');
    return;
  }
  const ip = clientSourceIp(event);
  const guestId = ip ? crypto.createHash('sha256').update(String(ip)).digest('hex').slice(0, 32) : '';
  if (!guestId || !(await checkRateLimit(`guestwelcome#${guestId}`, GUEST_RATE_LIMIT_MAX))) {
    await rejectStream(429, 'guest_rate_limited', 'Try again in a bit.');
    return;
  }
  const welcomeSet = await loadOrGenerateGuestWelcomeSet();
  await writeSse(stream, 'meta', { request_id: requestId, contract_version: LIBRARIAN_CONTRACT_VERSION, guest: true });
  if (welcomeSet.suggestions.length || welcomeSet.greeting_lines.length) {
    await writeSse(stream, 'suggestions', {
      suggestions: welcomeSet.suggestions,
      greeting_lines: welcomeSet.greeting_lines
    });
  }
  await writeSse(stream, 'done', { request_id: requestId, guest: true });
}

async function handleGuestChat({ event, body, stream, requestId, start, rejectStream }: GuestChatContext) {
  if (String(process.env.THINGY_GUEST_CHAT || 'on').toLowerCase() === 'off') {
    await rejectStream(
      401,
      'session_invalid',
      'That needs a signed-in reader - sign in free at thingy.thingelstad.com.'
    );
    return;
  }
  // Guests only exist inside the web app; every real browser reaches us
  // through the thingy distribution, which stamps the origin marker.
  // Direct-to-Lambda scripted traffic (the 2026-09-02 fleet) fails here
  // before any quota or rate-limit spend.
  if (!guestOriginOk(event)) {
    await rejectStream(
      401,
      'guest_origin_required',
      'Please use thingy.thingelstad.com to ask Thingy as a guest.',
      {},
      forwardingShape(event)
    );
    return;
  }
  const question = String(body.message || '').trim();
  if (!question) {
    await rejectStream(400, 'empty_question', 'Ask me something first.');
    return;
  }
  if (question.length > Number(process.env.MAX_QUESTION_CHARS || '1200')) {
    await rejectStream(400, 'question_too_long', "That's a long one - trim it down a bit.");
    return;
  }
  const ip = clientSourceIp(event);
  if (!ip) {
    await rejectStream(401, 'guest_no_ip', 'Please sign in at thingy.thingelstad.com to use Thingy.');
    return;
  }
  const guestId = crypto.createHash('sha256').update(String(ip)).digest('hex').slice(0, 32);
  if (!(await checkRateLimit(`guestchat#${guestId}`, GUEST_RATE_LIMIT_MAX))) {
    await rejectStream(
      429,
      'guest_rate_limited',
      'Guest questions are moving too fast. Try again in a bit, or sign in.',
      {},
      { guest_hash: guestId, ...forwardingShape(event) }
    );
    return;
  }
  // Per-visitor first so a capped visitor's retries cannot drain the
  // global pool (it is the dollar breaker; global-first let one scripted
  // capped visitor deplete it with zero model spend behind it). When only
  // the GLOBAL pool rejects, refund the visitor's unit so a tripped
  // breaker doesn't also burn one of their three questions.
  const perVisitor = await consumeDailyQuotaStrict('guest', guestId, guestDailyQuota());
  if (!perVisitor.allowed) {
    await rejectStream(
      429,
      'guest_daily_quota',
      "You've used today's guest questions. Sign in - free for Weekly Thing readers - to keep going.",
      { guest_remaining: 0 },
      { guest_hash: guestId }
    );
    return;
  }
  const globalPool = await consumeDailyQuotaStrict('guest', 'global', guestGlobalDailyQuota());
  if (!globalPool.allowed) {
    await refundDailyQuota('guest', guestId);
    await rejectStream(
      429,
      'guest_global_quota_exhausted',
      'Guest questions are done for today. Sign in - free for Weekly Thing readers - to keep asking.',
      { guest_remaining: 0 },
      { guest_hash: guestId }
    );
    return;
  }
  const guestRemaining = Math.max(0, perVisitor.max - perVisitor.count);
  const scope = normalizeScope(body.scope);
  let history = sanitizeHistory(body.history);
  // A share link continuation: the shared conversation's active chain is
  // loaded server-side by token (never client-supplied) and prepended as
  // context before the guest's own turns.
  const shareToken = String(body.share_token || '').trim();
  let shareSeeded = false;
  if (shareToken) {
    try {
      const snapshot = await loadSharedConversationSnapshot(shareToken);
      if (snapshot) {
        history = [...sharedSnapshotHistory(snapshot.messages), ...history].slice(-24);
        shareSeeded = true;
        logEvent('info', 'share_continuation_started', {
          guest: true,
          request_id: requestId,
          shared_conversation_id: snapshot.share.conversationId,
          context_messages: history.length
        });
      }
    } catch (error) {
      logEvent('warning', 'guest_share_context_failed', { error_type: errorName(error) });
    }
  }
  const readerContext = [
    'Guest visitor previewing Thingy without an account. Do not reference account features, saved conversations, or personal history.',
    shareSeeded
      ? 'The earlier turns in the conversation context come from a conversation another reader shared a link to; this visitor arrived fresh from that link and did not write them. Never say "as you asked earlier" about the seeded turns.'
      : ''
  ]
    .filter(Boolean)
    .join(' ');
  await writeSse(stream, 'meta', {
    request_id: requestId,
    mode: 'thingy',
    guest: true,
    guest_remaining: guestRemaining,
    contract_version: LIBRARIAN_CONTRACT_VERSION
  });
  await writeSse(stream, 'status', { message: 'Reading your question...' });
  const preflight = await evaluatePromptPreflight(question, scope, history, { readerContext, mode: 'thingy' });
  if (preflight.action === 'direct') {
    preflight.direct_answer = sanitizeAnswerProse(preflight.direct_answer);
    await writeSse(stream, 'answer_delta', { delta: preflight.direct_answer });
    await writeSse(stream, 'citations', { citations: [] });
    await writeSse(stream, 'done', {
      request_id: requestId,
      mode: 'thingy',
      guest: true,
      guest_remaining: guestRemaining,
      receipt: preflightReceipt(preflight, start)
    });
    logEvent('info', 'guest_chat_completed', {
      guest_hash: guestId,
      request_id: requestId,
      preflight_direct: true,
      question_chars: question.length,
      guest_remaining: guestRemaining,
      duration_ms: Math.round(performance.now() - start)
    });
    return;
  }
  await writeSse(stream, 'status', { message: 'Investigating the archive...' });
  let deadlineExceeded = false;
  const deadlineMs = chatDeadlineMs();
  const deadlineTimer = setTimeout(async () => {
    deadlineExceeded = true;
    try {
      await writeSse(stream, 'error', {
        error: 'Thingy got lost in the stacks on that one. Try a narrower angle.',
        request_id: requestId
      });
    } catch {}
    try {
      stream.end();
    } catch {}
    logEvent('warning', 'guest_chat_deadline_exceeded', {
      guest_hash: guestId,
      request_id: requestId,
      deadline_ms: deadlineMs
    });
  }, deadlineMs);
  let result;
  try {
    result = await streamAgentAnswer(question, history, stream, {
      readerContext,
      scope,
      mode: 'thingy',
      preflight,
      subscriberHash: `guest#${guestId}`,
      requestId,
      conversationId: '',
      deadlineExceeded: () => deadlineExceeded,
      toolNames: WEB_TOOLS
    });
  } finally {
    clearTimeout(deadlineTimer);
  }
  if (deadlineExceeded) return;
  await writeSse(stream, 'citations', { citations: result.citations });
  await writeSse(stream, 'done', {
    request_id: requestId,
    mode: 'thingy',
    guest: true,
    guest_remaining: guestRemaining,
    receipt: turnReceipt(result)
  });
  logEvent('info', 'guest_chat_completed', {
    guest_hash: guestId,
    request_id: requestId,
    question_chars: question.length,
    citation_count: result.citations.length,
    guest_remaining: guestRemaining,
    duration_ms: Math.round(performance.now() - start)
  });
}

export async function handleStreamRequest(
  event: LibrarianHttpEvent,
  responseStream: ResponseStream,
  context: { awsRequestId?: string } = {}
) {
  const start = performance.now();
  const requestId = context?.awsRequestId || event.requestContext?.requestId || crypto.randomUUID();
  const { method, path } = methodAndPath(event);
  const summary = { request_id: requestId, method, path, origin: normalizeHeaders(event.headers || {}).origin };
  try {
    await loadRuntimeSecrets();
  } catch {
    // Logged by the loader; nothing here may run without its keys.
    const stream = jsonResponseStream(responseStream, 503);
    stream.write(JSON.stringify({ error: 'The Librarian is temporarily unavailable. Try again shortly.' }));
    stream.end();
    return;
  }
  if (!supportsRequestedContract(event.headers || {})) {
    const stream = jsonResponseStream(responseStream, 409);
    stream.write(
      JSON.stringify({
        error: 'This Thingy client uses an unsupported Librarian contract version.',
        contract_version: LIBRARIAN_CONTRACT_VERSION,
        request_id: requestId
      })
    );
    stream.end();
    logEvent('warning', 'contract_version_rejected', {
      ...summary,
      status_code: 409,
      contract_version: LIBRARIAN_CONTRACT_VERSION
    });
    return;
  }
  let subscriberHash = '';
  logEvent('info', 'request_started', { ...summary, ...forwardingShape(event) });

  if (method === 'OPTIONS') {
    const stream = streamFromResponse(responseStream, event, 204);
    stream.end();
    return;
  }

  if (method === 'GET' && path.endsWith('/health')) {
    // ?probe=keyword (the release probe, scripts/native-release.mjs) also
    // opens the keyword index and asks it a fixed keyword question, so a
    // runtime that cannot read it fails before promotion. No reader input
    // reaches the query.
    const keywordIndex =
      event.queryStringParameters?.probe === 'keyword' ? { keyword_index: await keywordIndexProbe() } : {};
    const stream = jsonResponseStream(responseStream, 200);
    stream.write(
      JSON.stringify({
        ok: true,
        service: 'weekly-thing-librarian-stream',
        contract_version: LIBRARIAN_CONTRACT_VERSION,
        model: agentModel(),
        fast_model: fastModel(),
        premium_model: premiumModel(),
        embedding_model: loadedEmbeddingModel(),
        rerank_model: rerankModel(),
        ...buildInfo(),
        ...keywordIndex
      })
    );
    stream.end();
    logEvent('info', 'request_completed', {
      ...summary,
      status_code: 200,
      duration_ms: Math.round(performance.now() - start)
    });
    return;
  }

  if (method === 'POST' && path.endsWith('/feedback')) {
    const body = parseBody(event);
    const payload = verifyToken(resolveSessionToken(event, body).token);
    const active = payload ? await sessionAllowedForThingyProfile(payload) : false;
    const result =
      active && payload
        ? await recordFeedback({
            subscriberHash: String(payload.sub || ''),
            requestId: body.request_id,
            reaction: body.reaction,
            comment: body.comment
          })
        : {
            statusCode: 401,
            payload: {
              error: 'That needs a signed-in reader - sign in free at thingy.thingelstad.com.',
              request_id: requestId
            }
          };
    const stream = jsonResponseStream(responseStream, result.statusCode);
    stream.write(JSON.stringify(result.payload));
    stream.end();
    logEvent('info', 'request_completed', {
      ...summary,
      status_code: result.statusCode,
      duration_ms: Math.round(performance.now() - start)
    });
    return;
  }

  if (method === 'POST' && path.endsWith('/retrieve')) {
    // Service retrieval. Same Bedrock embed → vector search → Cohere
    // rerank pipeline /chat uses, exposed as a passages-only JSON response
    // (no model call). Auth via LIBRARIAN_RETRIEVE_SECRET, not a per-user
    // token: the callers are services - WT Builder (Echoes, the link wand,
    // the archive-leg verify), AT Builder (hooks, prospecting), and the
    // golden retrieval harness.
    const body = parseBody(event);
    const secretState = retrieveSecretOk(body);
    if (secretState === null) {
      const s503 = jsonResponseStream(responseStream, 503);
      s503.write(JSON.stringify({ error: 'Service retrieval is not enabled.' }));
      s503.end();
      logEvent('warning', 'retrieve_service_disabled', { ...summary, status_code: 503 });
      return;
    }
    if (!secretState) {
      const s401 = jsonResponseStream(responseStream, 401);
      s401.write(JSON.stringify({ error: 'Retrieval secret rejected.' }));
      s401.end();
      logEvent('warning', 'retrieve_bad_secret', { ...summary, status_code: 401 });
      return;
    }
    const query = String(body.query || '').trim();
    if (!query) {
      const s400 = jsonResponseStream(responseStream, 400);
      s400.write(JSON.stringify({ error: 'query is required.' }));
      s400.end();
      logEvent('warning', 'retrieve_rejected', { ...summary, status_code: 400, reason: 'empty_query' });
      return;
    }
    const filters = objectValue(body.filters);
    const filterError = retrievalFilterError(filters);
    if (filterError) {
      const s400 = jsonResponseStream(responseStream, 400);
      s400.write(JSON.stringify({ error: filterError }));
      s400.end();
      logEvent('warning', 'retrieve_rejected', { ...summary, status_code: 400, reason: 'bad_filter' });
      return;
    }
    if (!(await checkRateLimit('service#retrieve', Number(process.env.RETRIEVE_RATE_LIMIT_MAX || 600)))) {
      const s429 = jsonResponseStream(responseStream, 429);
      s429.write(JSON.stringify({ error: 'Retrieval rate limit exceeded. Try again shortly.' }));
      s429.end();
      logEvent('warning', 'retrieve_rate_limited', { ...summary, status_code: 429 });
      return;
    }
    const requestedK = Number(body.k || 12);
    const limit = Math.max(1, Math.min(Number.isFinite(requestedK) ? requestedK : 12, 40));
    // Optional scope, default weekly_thing, so a caller that sends none keeps
    // WT-only passages. WT Builder's Echoes sends 'all' (4.11).
    filters.scope = normalizeScope(body.scope ?? filters.scope);
    // Who is asking (wt-builder, at-builder, golden...), for the log only.
    const caller = typeof body.caller === 'string' ? body.caller.slice(0, 40) : '';
    try {
      const passages = await retrieve(query, limit, filters);
      const compact = passages.map((p) => compactSource(p, 2000));
      const s200 = jsonResponseStream(responseStream, 200);
      s200.write(
        JSON.stringify({
          passages: compact,
          embedding_model: loadedEmbeddingModel(),
          rerank_model: rerankModel(),
          request_id: requestId
        })
      );
      s200.end();
      logEvent('info', 'retrieve_completed', {
        ...summary,
        caller,
        scope: filters.scope,
        filter_keys: Object.keys(filters)
          .filter((key) => key !== 'scope')
          .sort(),
        query_chars: query.length,
        k: limit,
        passage_count: compact.length,
        duration_ms: Math.round(performance.now() - start)
      });
    } catch (error) {
      const s500 = jsonResponseStream(responseStream, 500);
      s500.write(JSON.stringify({ error: 'Retrieval failed.', request_id: requestId }));
      s500.end();
      logEvent('error', 'retrieve_failed', { ...summary, caller, status_code: 500, error_type: errorName(error) });
    }
    return;
  }

  // tools/v1, the thingelstad.com MCP's door to the tools
  // (shared/tools-v1.mts). Only a SigV4-signed call straight to the live
  // endpoint gets here: CloudFront stamps X-Amz-Cf-Id on every origin
  // request, so a request carrying it came through a distribution and is
  // refused, whatever a behavior routes.
  if (path === '/tools/v1') {
    const finish = (statusCode: number, payload: unknown, fields: JsonRecord = {}) => {
      const stream = jsonResponseStream(responseStream, statusCode, {});
      stream.write(JSON.stringify(payload));
      stream.end();
      logEvent(statusCode < 400 ? 'info' : 'warning', 'tools_v1_request_completed', {
        ...summary,
        ...fields,
        status_code: statusCode,
        duration_ms: Math.round(performance.now() - start)
      });
    };
    try {
      if (normalizeHeaders(event.headers || {})['x-amz-cf-id']) {
        finish(
          403,
          { error: { code: 'forbidden', message: 'tools/v1 is not served through CloudFront.' } },
          {
            reason: 'via_cloudfront'
          }
        );
        return;
      }
      if (method !== 'POST') {
        finish(405, { error: { code: 'bad_request', message: 'Use POST for tools/v1.' } });
        return;
      }
      const body = parseBody(event);
      if (body.action === 'call') {
        const limit = Number(process.env.TOOLS_V1_RATE_LIMIT_MAX || 6000);
        if (!(await checkRateLimit('service#tools_v1', limit))) {
          finish(429, {
            error: { code: 'rate_limited', message: 'tools/v1 hourly limit reached. Try again shortly.' }
          });
          return;
        }
      }
      const invoke = async (name: string, input: JsonRecord) => {
        const handler = (ARCHIVE_TOOLS as Record<string, (input?: JsonRecord, context?: JsonRecord) => unknown>)[name];
        if (!handler) throw new Error(`Unknown tool: ${name}`);
        return handler(input, { scope: 'all' });
      };
      const result = await handleToolsV1(body, invoke);
      finish(result.statusCode, { ...result.payload, request_id: requestId }, result.log);
    } catch (error) {
      logEvent('error', 'request_failed', errorFields(error, { ...summary, route: 'tools_v1' }));
      try {
        finish(500, { error: { code: 'internal_error', message: 'tools/v1 failed.' }, request_id: requestId });
      } catch {
        try {
          responseStream.end();
        } catch {
          /* stream already gone */
        }
      }
    }
    return;
  }

  // Wrapped: these routes used to dispatch outside any try/catch, so an
  // infra throw (Dynamo throttle in a rate-limit check, etc.) hung the
  // stream with no request_failed line and no terminal log - invisible
  // to the handled-failures alarm (observability gap 5).
  if (path.endsWith('/tools') || path.endsWith('/mcp')) {
    const routeName = path.endsWith('/tools') ? 'web_tools' : 'mcp';
    try {
      if (routeName === 'web_tools') {
        await handleWebToolsRoute({ event, responseStream, method, summary, start });
      } else {
        await handleMcpRoute({ event, responseStream, method, summary, start });
      }
    } catch (error) {
      logEvent('error', 'request_failed', errorFields(error, { ...summary, route: routeName }));
      try {
        const s500 = jsonResponseStream(responseStream, 500);
        s500.write(JSON.stringify({ error: "Thingy isn't answering right now - try again in a minute." }));
        s500.end();
      } catch {
        try {
          responseStream.end();
        } catch {
          /* stream already gone */
        }
      }
    }
    return;
  }

  const isStreamRoute = method === 'POST' && (path.endsWith('/chat') || path.endsWith('/welcome'));
  const stream = streamFromResponse(responseStream, event, isStreamRoute ? 200 : 404);
  // SSE responses are always HTTP 200 on the wire, so the terminal
  // request_completed line carries the logical outcome instead. Handled
  // rejections go through rejectStream so each one is countable in
  // CloudWatch (the chat_request_rejected metric filter matches them).
  let outcomeStatus = isStreamRoute ? 200 : 404;
  let outcomeReason = '';
  const rejectStream = async (
    statusCode: number,
    reason: string,
    message: unknown,
    extra: JsonRecord = {},
    logFields: JsonRecord = {}
  ) => {
    outcomeStatus = statusCode;
    outcomeReason = reason;
    logEvent('warning', 'chat_request_rejected', {
      ...summary,
      subscriber_hash: subscriberHash || undefined,
      status_code: statusCode,
      reason,
      ...logFields
    });
    await writeSse(stream, 'error', { error: message, request_id: requestId, ...extra });
  };
  try {
    if (!isStreamRoute) {
      await rejectStream(404, 'not_found', 'Not found.');
      return;
    }

    const body = parseBody(event);
    const payload = verifyToken(resolveSessionToken(event, body).token);
    if (!payload || !(await sessionAllowedForThingyProfile(payload))) {
      // No valid session: /chat falls through to the guest lane; /welcome
      // serves the daily corpus-grounded guest suggestions (the client
      // keeps its own static guest greeting text).
      if (path.endsWith('/chat')) {
        await handleGuestChat({ event, body, stream, requestId, start, rejectStream });
        return;
      }
      if (path.endsWith('/welcome')) {
        await handleGuestWelcome({ event, stream, requestId, rejectStream });
        return;
      }
      await rejectStream(
        401,
        'session_invalid',
        'That needs a signed-in reader - sign in free at thingy.thingelstad.com.'
      );
      return;
    }
    subscriberHash = String(payload.sub || '');

    if (path.endsWith('/welcome')) {
      const modeAccess = await resolveRequestedConversationMode({
        body,
        payload,
        subscriberHash,
        conversationId: ''
      });
      if (!modeAccess.ok) {
        await rejectStream(403, 'mode_denied', modeAccess.error);
        return;
      }
      if (
        !(await checkRateLimit(`welcome#${String(payload.sub)}`, Number(process.env.RATE_LIMIT_MAX || RATE_LIMIT_MAX)))
      ) {
        await rejectStream(
          429,
          'rate_limited',
          "That's a lot of questions in one hour - give Thingy a few minutes to catch up."
        );
        return;
      }
      // Contract 4.10: the greeting prose is composed client-side (time-
      // aware salutation + a line from greeting_lines), so /welcome no
      // longer writes prose, no longer charges the chat quota (there is no
      // per-call model cost on the hit path), and answers instantly from
      // the precomputed set. Post-turn refreshes keep the set current; the
      // inline generation below only runs for a reader with no fresh set.
      await writeSse(stream, 'meta', { request_id: requestId, contract_version: LIBRARIAN_CONTRACT_VERSION });
      let welcomeSet = await readReaderWelcomeSet(subscriberHash);
      let welcomeSource = 'stored';
      if (!welcomeSetFresh(welcomeSet)) {
        await writeSse(stream, 'status', { message: 'Thingy is getting oriented...' });
        welcomeSource = 'inline';
        try {
          welcomeSet = await refreshReaderWelcomeSet({ subscriberHash, force: true });
        } catch (error) {
          logEvent('warning', 'welcome_inline_refresh_failed', { error_type: errorName(error) });
          welcomeSet = null;
        }
      }
      if (welcomeSet && (welcomeSet.suggestions.length || welcomeSet.greeting_lines.length)) {
        await writeSse(stream, 'suggestions', {
          suggestions: welcomeSet.suggestions,
          greeting_lines: welcomeSet.greeting_lines
        });
      }
      await writeSse(stream, 'done', { request_id: requestId, mode: modeAccess.mode });
      logEvent('info', 'welcome_completed', {
        subscriber_hash: subscriberHash,
        mode: modeAccess.mode,
        source: welcomeSource,
        greeting_line_count: welcomeSet?.greeting_lines.length ?? 0,
        suggestion_count: welcomeSet?.suggestions.length ?? 0,
        duration_ms: Math.round(performance.now() - start)
      });
      return;
    }

    const question = String(body.message || '').trim();
    const scope = normalizeScope(body.scope);
    const userProfile = normalizeUserProfile(body.user_profile);
    const suppliedPreferredName = userProfile.preferred_name || extractPreferredNameFromMessage(question);
    let effectiveUserProfile = {
      ...userProfile,
      preferred_name: suppliedPreferredName || userProfile.preferred_name
    };
    let readerContext = readerContextPrompt(body.client_context, effectiveUserProfile);
    const requestedConversationId = validConversationId(body.conversation_id || body.conversationId);
    const conversationId = requestedConversationId || crypto.randomUUID();
    // Branch anchor from 4.3 clients: the request_id of the turn this
    // message follows. Context building and the recorded turn both use it
    // so edited/regenerated branches never see abandoned-branch turns.
    // Presence of the field matters: a branching-aware client sending ''
    // means "root turn - nothing precedes me" (an edit of the first
    // message), which becomes the 'root' sentinel so history stays empty.
    // Clients that omit the field entirely keep the legacy linear chain.
    const hasParentField = Object.prototype.hasOwnProperty.call(body || {}, 'parent_request_id');
    const parentRequestId = hasParentField ? String(body.parent_request_id || '').trim() || 'root' : '';
    const modeAccess = await resolveRequestedConversationMode({
      body,
      payload,
      subscriberHash,
      conversationId: requestedConversationId
    });
    if (!modeAccess.ok) {
      await rejectStream(403, 'mode_denied', modeAccess.error);
      return;
    }
    let history = await loadUserConversationHistory({
      dynamodb,
      tableName: process.env.TABLE_NAME,
      subscriberHash,
      conversationId,
      parentRequestId,
      logEvent
    });
    // A signed-in reader continuing FROM a share link: their follow-up
    // starts a conversation of their own, seeded with the shared chain as
    // context. Applies only to the first turn (no requested conversation,
    // no history of its own); the fork never writes into the sharer's
    // conversation.
    const shareToken = String(body.share_token || '').trim();
    if (shareToken && !requestedConversationId && history.length === 0) {
      try {
        const snapshot = await loadSharedConversationSnapshot(shareToken);
        if (snapshot) {
          history = sharedSnapshotHistory(snapshot.messages);
          readerContext = [
            readerContext,
            'The earlier turns in the conversation context come from a conversation another reader shared a link to; this reader arrived fresh from that link and did not write them. Never say "as you asked earlier" about the seeded turns.'
          ]
            .filter(Boolean)
            .join(' ');
          logEvent('info', 'share_continuation_started', {
            subscriber_hash: subscriberHash,
            request_id: requestId,
            shared_conversation_id: snapshot.share.conversationId,
            context_messages: history.length
          });
        }
      } catch (error) {
        logEvent('warning', 'share_context_failed', { error_type: errorName(error) });
      }
    }
    if (!question) {
      await rejectStream(400, 'empty_question', 'Ask me something first.');
      return;
    }
    if (question.length > Number(process.env.MAX_QUESTION_CHARS || '1200')) {
      await rejectStream(400, 'question_too_long', "That's a long one - trim it down a bit.");
      return;
    }
    if (!(await checkRateLimit(String(payload.sub)))) {
      await rejectStream(
        429,
        'rate_limited',
        "That's a lot of questions in one hour - give Thingy a few minutes to catch up."
      );
      return;
    }
    // Daily per-user budget pool (independent from the MCP pool). Rate
    // limits smooth bursts; this caps what any one reader can spend.
    if (!isOwnerSubscriberHash(subscriberHash)) {
      const chatMax = quotaMaxForEntitlements(
        chatDailyQuota(),
        Array.isArray(payload.entitlements) ? (payload.entitlements as string[]) : []
      );
      const quota = await consumeDailyQuota('chat', subscriberHash, chatMax);
      if (!quota.allowed) {
        await rejectStream(
          429,
          'daily_quota_exceeded',
          "You've reached today's conversation limit. It resets at midnight UTC - see you tomorrow!"
        );
        return;
      }
    }
    if (effectiveUserProfile.preferred_name) {
      await recordUserPreferredName(subscriberHash, effectiveUserProfile.preferred_name);
    }

    // Fetch the user profile row so the preferred name reaches the prompt
    // even when the client didn't supply it.
    const userMemory = await getUserMemory(subscriberHash);
    if (!effectiveUserProfile.preferred_name && userMemory?.preferred_name) {
      effectiveUserProfile = {
        ...effectiveUserProfile,
        preferred_name: userMemory.preferred_name
      };
      readerContext = readerContextPrompt(body.client_context, effectiveUserProfile);
    }

    await writeSse(stream, 'meta', {
      request_id: requestId,
      conversation_id: conversationId,
      mode: modeAccess.mode,
      contract_version: LIBRARIAN_CONTRACT_VERSION
    });
    await writeSse(stream, 'status', { message: 'Reading your question...' });
    const preflight = await evaluatePromptPreflight(question, scope, history, {
      readerContext,
      mode: modeAccess.mode
    });
    if (preflight.action === 'direct') {
      preflight.direct_answer = sanitizeAnswerProse(preflight.direct_answer);
      const citations: Citation[] = [];
      await writeSse(stream, 'answer_delta', { delta: preflight.direct_answer });
      await writeSse(stream, 'citations', { citations });
      const conversation = await recordUserConversationTurn({
        dynamodb,
        tableName: process.env.TABLE_NAME,
        subscriberHash,
        conversationId,
        question,
        parentRequestId,
        answer: preflight.direct_answer,
        scope,
        mode: modeAccess.mode,
        requestId,
        citations,
        preflight,
        toolTrace: stampedToolTrace(),
        metrics: {
          model: fastModel(),
          ...accumulateUsage(emptyUsageTotals(), (preflight as JsonRecord).usage),
          // The stored receipt (duration + tokens) must survive reload
          // like a normal answer's - without duration_ms the reloaded
          // turn rendered no receipt at all (QA R3-01).
          duration_ms: Math.round(performance.now() - start),
          stop_reason: 'preflight_direct'
        },
        logEvent
      });
      await writeSse(stream, 'done', {
        request_id: requestId,
        conversation_id: conversationId,
        // Persistence failure returns null; the contract types conversation
        // as an object, so omit it rather than stream an explicit null.
        ...(conversation ? { conversation } : {}),
        mode: modeAccess.mode,
        receipt: preflightReceipt(preflight, start)
      });
      // Guarded/direct turns still update memory — the question text was
      // recorded above, so let the user-memory row reflect that turn too.
      await updateUserMemoryAfterTurn(subscriberHash, effectiveUserProfile.preferred_name);
      await recordDailyUsage('chat', subscriberHash, preflightReceipt(preflight, start).total_tokens);
      await refreshWelcomeSetAfterTurn(subscriberHash);
      logEvent('info', 'chat_completed', {
        subscriber_hash: subscriberHash,
        request_id: requestId,
        conversation_id: conversationId,
        mode: modeAccess.mode,
        preflight_direct: true,
        question_chars: question.length,
        history_count: history.length,
        citation_count: 0,
        duration_ms: Math.round(performance.now() - start)
      });
      return;
    }

    await writeSse(stream, 'status', { message: 'Investigating the archive...' });
    let deadlineExceeded = false;
    const deadlineMs = chatDeadlineMs();
    const slowNoticeMs = Math.min(chatSlowNoticeMs(), Math.max(1000, deadlineMs - 1000));
    const slowNoticeTimer = setTimeout(async () => {
      if (deadlineExceeded) return;
      try {
        await writeSse(stream, 'status', {
          message: 'Still digging - this one goes deep...'
        });
      } catch {}
      logEvent('info', 'chat_slow_notice_sent', {
        request_id: requestId,
        conversation_id: conversationId,
        subscriber_hash: subscriberHash,
        mode: modeAccess.mode,
        slow_notice_ms: slowNoticeMs,
        deadline_ms: deadlineMs
      });
    }, slowNoticeMs);
    const deadlineTimer = setTimeout(async () => {
      deadlineExceeded = true;
      try {
        await writeSse(stream, 'error', {
          error: 'Thingy got lost in the stacks on that one. Try a narrower angle.',
          request_id: requestId
        });
      } catch {}
      try {
        stream.end();
      } catch {}
      logEvent('warning', 'chat_deadline_exceeded', {
        request_id: requestId,
        conversation_id: conversationId,
        subscriber_hash: subscriberHash,
        mode: modeAccess.mode,
        deadline_ms: deadlineMs
      });
    }, deadlineMs);
    // Supporters and the owner ride the premium model - same perk shape
    // as quota doubling: entitlement-routed, no mode machinery involved.
    const chatModel = chatModelForReader(
      subscriberHash,
      Array.isArray(payload.entitlements) ? (payload.entitlements as string[]) : []
    ).id;
    let result;
    try {
      result = await streamAgentAnswer(question, history, stream, {
        readerContext,
        scope,
        mode: modeAccess.mode,
        preflight,
        subscriberHash,
        requestId,
        conversationId,
        deadlineExceeded: () => deadlineExceeded,
        model: chatModel
      });
    } finally {
      clearTimeout(slowNoticeTimer);
      clearTimeout(deadlineTimer);
    }
    if (deadlineExceeded) {
      outcomeStatus = 504;
      outcomeReason = 'deadline_exceeded';
      await recordUserConversationTurn({
        dynamodb,
        tableName: process.env.TABLE_NAME,
        subscriberHash,
        conversationId,
        question,
        parentRequestId,
        answer: 'Thingy got lost in the stacks before finding a reliable answer to this one.',
        scope,
        mode: modeAccess.mode,
        requestId,
        citations: [],
        preflight,
        toolTrace: result?.toolTrace || stampedToolTrace(),
        metrics: {
          ...(result?.metrics || {}),
          model: result?.metrics?.model || agentModel(),
          duration_ms: Math.round(performance.now() - start),
          stop_reason: 'app_deadline_exceeded'
        },
        logEvent
      });
      return;
    }
    const answer = result.answer;
    const citations = result.citations;
    const conversation = await recordUserConversationTurn({
      dynamodb,
      tableName: process.env.TABLE_NAME,
      subscriberHash,
      conversationId,
      question,
      parentRequestId,
      answer,
      scope,
      mode: modeAccess.mode,
      requestId,
      citations,
      preflight,
      toolTrace: result.toolTrace,
      metrics: result.metrics,
      logEvent
    });
    await writeSse(stream, 'citations', { citations });
    await writeSse(stream, 'done', {
      request_id: requestId,
      conversation_id: conversationId,
      ...(conversation ? { conversation } : {}),
      mode: modeAccess.mode,
      receipt: turnReceipt(result)
    });
    // Update per-user memory after the answer ships. If the sid has
    // rotated since the prior turn, this also triggers a Bedrock-
    // synthesized summary of the previous session.
    await updateUserMemoryAfterTurn(subscriberHash, effectiveUserProfile.preferred_name);
    await recordDailyUsage('chat', subscriberHash, turnReceipt(result).total_tokens);
    await refreshWelcomeSetAfterTurn(subscriberHash);
    logEvent('info', 'chat_completed', {
      subscriber_hash: subscriberHash,
      request_id: requestId,
      conversation_id: conversationId,
      mode: modeAccess.mode,
      question_chars: question.length,
      history_count: history.length,
      citation_count: citations.length,
      duration_ms: Math.round(performance.now() - start)
    });
  } catch (error) {
    outcomeStatus = 500;
    outcomeReason = 'unhandled_error';
    logEvent(
      'error',
      'request_failed',
      errorFields(error, {
        ...summary,
        subscriber_hash: subscriberHash
      })
    );
    await writeSse(stream, 'error', {
      error: "Thingy couldn't put an answer together just now. Ask again.",
      request_id: requestId
    });
  } finally {
    logEvent('info', 'request_completed', {
      ...summary,
      status_code: outcomeStatus,
      reason: outcomeReason || undefined,
      duration_ms: Math.round(performance.now() - start)
    });
    stream.end();
  }
}

function responseWithHeaders(
  stream: ResponseStream,
  metadata: { statusCode: number; headers: Record<string, string> }
): ResponseStream {
  if (stream.start) {
    stream.start(metadata.statusCode, metadata.headers);
    return stream;
  }
  return awslambda.HttpResponseStream.from(stream, metadata);
}
