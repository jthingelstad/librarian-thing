import { DeleteItemCommand, GetItemCommand, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { dynamodb, agentModel, fastModel } from '../shared/aws-clients.mjs';
import { buildInfo } from '../shared/build-info.mjs';
import { CACHE_BREAKPOINT, anthropic, oneShotInferenceConfig, oneShotText } from '../shared/anthropic.mjs';
import {
  createSubscriber,
  buttondownErrorFields,
  ensureThingyTag,
  fetchSubscriber,
  isSuppressedError,
  resubscribeSubscriber,
  sanitizeAttribution,
  sendSubscriberReminder,
  subscriberStatus
} from '../shared/buttondown.mjs';
import { eventSummary, jsonResponse, methodAndPath, normalizeHeaders, parseBody } from '../shared/http.mjs';
import { recordAttempt, recordOutcome } from '../shared/subscribe-ledger.mjs';
import type { LibrarianHttpEvent, LibrarianHttpResponse } from '../shared/http.mjs';
import { magicTokenHash, validMagicCode, validMagicToken } from '../shared/magic-link.mjs';
import {
  clientIdentityHash,
  redeemMagicRowByTokenHash,
  sendLoginCodeEmail,
  verifyPendingCode
} from '../shared/magic-login.mjs';
import type { MagicRedeemResult, Subscriber } from '../shared/magic-login.mjs';
import { checkRateLimit } from '../shared/rate-limit.mjs';
import { signinNetworkAllowed } from '../shared/signin-limits.mjs';
import { checkTurnstile, turnstileModes, turnstileSiteForSource, turnstileTokenFrom } from '../shared/turnstile.mjs';
import type { TurnstileSurface } from '../shared/turnstile.mjs';
import {
  chatDailyQuota,
  quotaMaxForEntitlements,
  readDailyQuota,
  readDailyUsage,
  utcDayBucket
} from '../shared/quota.mjs';
import {
  ENTITLEMENT_VERIFICATION_SECONDS,
  PRIVILEGED_ENTITLEMENTS,
  createSessionToken,
  createSessionTokenForSub,
  emailHash,
  normalizeEmail,
  verifyToken
} from '../shared/session.mjs';
import { resolveSessionToken, withClearedSessionCookie, withSessionCookie } from '../shared/web-session.mjs';
import { authProfile, getUserMemory, recordUserPreferredName } from '../shared/user-memory.mjs';
import { deleteThingyProfile, sessionAllowedForThingyProfile } from '../shared/profile-deletion.mjs';
import {
  availableConversationModes,
  chatModelForReader,
  entitlementsForSubscriber,
  isOwnerSubscriberHash
} from '../shared/conversation-modes.mjs';
import { errorFields, logEvent } from '../shared/logging.mjs';
import { premiumThankYouSystemPrompt, thankYouClaimsToSustain } from '../shared/prompts.mjs';
import { handleSharedConversationView, handleUserConversations } from './conversation-routes.mjs';
import { librarianHomePage, retiredMcpResponse } from './mcp-moved.mjs';
import { loadUserConversationSummaries } from '../shared/conversation-store.mjs';
import { dynamoNumber, dynamoString } from '../shared/user-conversations.mjs';
import { loadRuntimeSecrets } from '../shared/runtime-secrets.mjs';
import { LIBRARIAN_CONTRACT_VERSION, supportsRequestedContract } from '../shared/librarian-contract.mjs';

const AUTH_RATE_LIMIT_MAX = 30;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
// Where a form sits: the Weekly Thing website's placements, Thingy, the
// blog's Weekly Thing card (www.thingelstad.com, beside the home greeting
// and under a post; 2026-10-21), and Release Notes (2026-10-25), whose
// server asks the way Thingy's page does. Every source but `thingy` and
// `release-notes` is the weekly site for Turnstile; `release-notes` is a
// site of its own that never refuses (shared/turnstile.mts).
const ALLOWED_SOURCES = new Set([
  'thingy',
  'release-notes',
  'site',
  'hero',
  'mid1',
  'mid2',
  'footer',
  'about',
  'issue',
  'blog-home',
  'blog-post'
]);

type JsonRecord = Record<string, unknown>;

function errorName(error: unknown) {
  return error instanceof Error ? error.constructor.name : 'Error';
}

/**
 * The `source` as Turnstile's log line gives it: a listed name as sent,
 * `none` when there was none, `unlisted` for anything else (a caller's free
 * text never reaches the log).
 */
function sourceForLog(value: unknown) {
  const raw = String(value || '')
    .trim()
    .toLowerCase();
  if (!raw) return 'none';
  return ALLOWED_SOURCES.has(raw) ? raw : 'unlisted';
}

function normalizeSource(value: unknown) {
  const raw = String(value || '')
    .trim()
    .toLowerCase();
  if (!raw) return 'site';
  return ALLOWED_SOURCES.has(raw) ? raw : 'site';
}

export { magicLinkBaseWithReturnPath } from '../shared/magic-login.mjs';

async function recordSession(sessionId: string, email: unknown, expiresAt: number) {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) return;
  const start = performance.now();
  await dynamodb.send(
    new PutItemCommand({
      TableName: tableName,
      Item: {
        pk: dynamoString(`session#${sessionId}`),
        sk: dynamoString('session'),
        email_hash: dynamoString(emailHash(email)),
        expires_at: dynamoNumber(expiresAt),
        ttl: dynamoNumber(expiresAt)
      }
    })
  );
  logEvent('info', 'session_recorded', {
    email_hash: emailHash(email),
    duration_ms: Math.round(performance.now() - start)
  });
}

async function recordSessionForSub(sessionId: string, sub: unknown, expiresAt: number) {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) return;
  const start = performance.now();
  await dynamodb.send(
    new PutItemCommand({
      TableName: tableName,
      Item: {
        pk: dynamoString(`session#${sessionId}`),
        sk: dynamoString('session'),
        email_hash: dynamoString(String(sub || '')),
        expires_at: dynamoNumber(expiresAt),
        ttl: dynamoNumber(expiresAt)
      }
    })
  );
  logEvent('info', 'session_refreshed_recorded', {
    subscriber_hash: sub,
    duration_ms: Math.round(performance.now() - start)
  });
}

async function generatePremiumThankYou() {
  const start = performance.now();
  const model = fastModel();
  const response = await anthropic().messages.create({
    model,
    system: [{ type: 'text', text: premiumThankYouSystemPrompt(), cache_control: CACHE_BREAKPOINT }],
    messages: [{ role: 'user', content: 'Generate a fresh thank-you under 28 words.' }],
    // One sentence under 28 words: low effort, and 2000 leaves room for the
    // thinking on top of the old 120-token text budget.
    ...oneShotInferenceConfig(model, { maxTokens: 120, thinkingMaxTokens: 2000, temperature: 0.7, effort: 'low' })
  });
  const text = oneShotText(response, { call: 'premium_thank_you', model, log: logEvent }).replace(/\s+/g, ' ').trim();
  if (!text || text.length > 220 || thankYouClaimsToSustain(text)) {
    throw new Error('Model returned invalid premium thank-you');
  }
  logEvent('info', 'premium_thank_you_generated', {
    model,
    duration_ms: Math.round(performance.now() - start),
    message_chars: text.length
  });
  return text;
}

async function authSuccessResponse(
  email: string,
  subscriber: Subscriber,
  source: string,
  event: LibrarianHttpEvent,
  start: number
) {
  const status = subscriberStatus(subscriber);
  const entitlements = entitlementsForSubscriber({ email, subscriber, status });
  const modes = availableConversationModes(entitlements);
  const { sessionId, expiresAt, token } = createSessionToken(email, undefined, { entitlements });
  await recordSession(sessionId, email, expiresAt);
  logEvent('info', 'auth_succeeded', {
    email_hash: emailHash(email),
    subscriber_status: status,
    entitlements,
    duration_ms: Math.round(performance.now() - start)
  });
  if (source === 'thingy') {
    // Best-effort: ensure the wt-thingy user tag is on this subscriber. Don't
    // block the auth response — a transient Buttondown error must not break login.
    ensureThingyTag(subscriber).catch((error: unknown) => {
      // buttondown.mts has no logging of its own - a tag failure was
      // vanishing entirely (observability audit).
      logEvent('warning', 'buttondown_tag_failed', errorFields(error, {}));
    });
  }
  const memory = await getUserMemory(emailHash(email));
  const payload: JsonRecord = {
    status,
    email: normalizeEmail(email),
    token,
    expires_at: expiresAt,
    entitlements,
    modes,
    profile: {
      ...authProfile(memory),
      entitlements,
      modes
    }
  };
  if (status === 'premium') {
    try {
      payload.message = await generatePremiumThankYou();
    } catch (error) {
      logEvent('warning', 'premium_thank_you_generation_failed', {
        email_hash: emailHash(email),
        error_type: errorName(error)
      });
      payload.message = 'Thanks for being a Weekly Thing Supporting Member.';
    }
  }
  // Every sign-in also sets the HttpOnly session cookie; the body token stays
  // for Bearer clients (qa-real, local dev) and the migration window.
  return withSessionCookie(jsonResponse(200, payload, event), token, expiresAt);
}

export function entitlementsForSessionPayload(payload: JsonRecord, nowSeconds = Math.floor(Date.now() / 1000)) {
  const entitlementsFresh = Number(payload?.entitlements_verified_until || 0) > nowSeconds;
  const entitlements = new Set<string>(
    entitlementsFresh && Array.isArray(payload.entitlements) ? payload.entitlements.map(String) : ['reader']
  );
  if (isOwnerSubscriberHash(payload?.sub)) {
    entitlements.add('owner');
    entitlements.add('supporting_member');
    entitlements.add('trusted_circle');
  }
  if (!entitlements.size) entitlements.add('reader');
  return Array.from(entitlements);
}

// Also serves the cookie-era 'session' action (asSession): same verify,
// re-verify, and re-mint flow, but an absent/invalid credential answers a
// calm 200 {authenticated:false} instead of a 401 - it is the UI's
// signed-in probe, not a failure.

// Server-side session state (audit A1): the session#<sid> rows written at
// every mint were write-only - sign-out cleared the cookie but the token
// (and the localStorage legacy copy) kept working, and refresh_session
// would slide it forever. Refresh/probe now require the row; sign-out
// deletes it, and a refresh marks the row it replaces so it ends a minute
// later (markSessionRowReplaced). A missing row is an ended session, never
// a tolerated one: every token with a sid had its row written at mint.
// Verification elsewhere stays HMAC-only (per-request Dynamo reads aren't
// worth it at this scale) - revocation bounds a stolen token to the
// CURRENT 30-day window instead of forever.

// How long a replaced session row can still be refreshed. Two tabs that
// load together (a browser restoring its tabs) both send the same cookie;
// without this window the second would be told it is signed out, and its
// answer would clear the cookie the first had just been given. The cost,
// accepted on purpose: a copy of the old token can be refreshed for this
// long after the reader's own refresh.
const SESSION_REPLACED_GRACE_SECONDS = 60;

// Whether a stored session row is live at `nowSeconds`. Decided by the
// clock, never by waiting for DynamoDB's TTL sweep (which can run days
// late): a row past its expiry is ended, and so is a replaced row past its
// grace window, whatever its expiry says.
export function sessionRowLive(
  item: Record<string, { N?: string; S?: string }> | undefined,
  nowSeconds = Math.floor(Date.now() / 1000)
) {
  if (!item) return false;
  if (Number(item.expires_at?.N || 0) <= nowSeconds) return false;
  const replacedAt = Number(item.replaced_at?.N || 0);
  if (replacedAt && replacedAt + SESSION_REPLACED_GRACE_SECONDS <= nowSeconds) return false;
  return true;
}

async function sessionRowActive(sessionId: unknown) {
  const tableName = process.env.TABLE_NAME;
  const sid = String(sessionId || '');
  if (!tableName || !sid) return true;
  try {
    const response = await dynamodb.send(
      new GetItemCommand({
        TableName: tableName,
        Key: { pk: dynamoString(`session#${sid}`), sk: dynamoString('session') }
      })
    );
    return sessionRowLive(response.Item);
  } catch (error) {
    // Fail open: a Dynamo hiccup must not sign everyone out.
    logEvent('warning', 'session_row_check_failed', errorFields(error, {}));
    return true;
  }
}

async function deleteSessionRow(sessionId: unknown) {
  const tableName = process.env.TABLE_NAME;
  const sid = String(sessionId || '');
  if (!tableName || !sid) return;
  try {
    await dynamodb.send(
      new DeleteItemCommand({
        TableName: tableName,
        Key: { pk: dynamoString(`session#${sid}`), sk: dynamoString('session') }
      })
    );
  } catch (error) {
    logEvent('warning', 'session_row_delete_failed', errorFields(error, {}));
  }
}

// A refresh replaces a session: the row the presented token names is marked
// replaced when the new one is issued, and ends SESSION_REPLACED_GRACE_SECONDS
// later (before this, every refresh left its old row active for its full 30
// days, and sign-out deleted only the newest one, so an older copy of a
// token could be refreshed after the reader signed out). The mark is one
// conditional update: the row must exist and not be marked yet, so the
// window starts at the first refresh and a later one cannot stretch it.
//   'replaced'  - the row is marked (by this request, or already by another
//                 inside the window: a second tab). Issue the new session.
//   'gone'      - the row is missing (a sign-out landed between the check and
//                 here) or its window has passed. Issue nothing.
//   'unchecked' - nothing to mark or no answer: no table, a token from before
//                 session ids (no sid, so it never had a row), or a Dynamo
//                 error. sessionRowActive lets the same three through, and
//                 for the same reason: a Dynamo hiccup must not sign
//                 everyone out. The old row then lives until its own expiry.
async function markSessionRowReplaced(sessionId: unknown): Promise<'replaced' | 'gone' | 'unchecked'> {
  const tableName = process.env.TABLE_NAME;
  const sid = String(sessionId || '');
  if (!tableName || !sid) return 'unchecked';
  const key = { pk: dynamoString(`session#${sid}`), sk: dynamoString('session') };
  const nowSeconds = Math.floor(Date.now() / 1000);
  const until = nowSeconds + SESSION_REPLACED_GRACE_SECONDS;
  try {
    await dynamodb.send(
      new UpdateItemCommand({
        TableName: tableName,
        Key: key,
        // The stored expiry and the table's TTL attribute both come down to
        // the end of the window, so the expiry check ends the row by the
        // clock and DynamoDB sweeps it afterwards.
        UpdateExpression: 'SET replaced_at = :now, expires_at = :until, #ttl = :until',
        ConditionExpression: 'attribute_exists(pk) AND attribute_not_exists(replaced_at)',
        ExpressionAttributeNames: { '#ttl': 'ttl' },
        ExpressionAttributeValues: { ':now': dynamoNumber(nowSeconds), ':until': dynamoNumber(until) }
      })
    );
    return 'replaced';
  } catch (error) {
    if ((error as { name?: string })?.name !== 'ConditionalCheckFailedException') {
      logEvent('warning', 'session_row_replace_failed', errorFields(error, {}));
      return 'unchecked';
    }
  }
  // The condition failed: the row is gone, or another refresh marked it
  // first. Read it to tell the two apart.
  try {
    const response = await dynamodb.send(new GetItemCommand({ TableName: tableName, Key: key, ConsistentRead: true }));
    return sessionRowLive(response.Item) ? 'replaced' : 'gone';
  } catch (error) {
    logEvent('warning', 'session_row_replace_failed', errorFields(error, {}));
    return 'unchecked';
  }
}

// The answer for a session that is over (signed out, expired, or replaced by
// a refresh more than a minute ago): the probe's calm signed-out 200 with
// the cookie cleared, or the 401 the refresh action has always given. The
// web client handles both.
function sessionEndedResponse(event: LibrarianHttpEvent, asSession: boolean) {
  if (asSession) return withClearedSessionCookie(jsonResponse(200, { authenticated: false }, event));
  return jsonResponse(401, { error: 'Sign in again to continue.' }, event);
}

// A sliding session may be re-minted for at most 90 days from the original
// magic-link sign-in; past that, a clean re-auth is required.
const SESSION_SLIDE_MAX_SECONDS = 90 * 24 * 60 * 60;

async function refreshSession(event: LibrarianHttpEvent, body: JsonRecord, start: number, asSession = false) {
  const credential = resolveSessionToken(event, body);
  const payload = verifyToken(credential.token);
  if (!payload?.sub || !(await sessionAllowedForThingyProfile(payload))) {
    logEvent('info', asSession ? 'auth_session_probe_unauthenticated' : 'auth_refresh_rejected', {
      credential_source: credential.source
    });
    if (asSession) return jsonResponse(200, { authenticated: false }, event);
    return jsonResponse(401, { error: 'Sign in again to continue.' }, event);
  }
  if (!(await sessionRowActive(payload.sid))) {
    logEvent('info', 'auth_refresh_session_revoked', { subscriber_hash: payload.sub });
    return sessionEndedResponse(event, asSession);
  }
  const nowForAge = Math.floor(Date.now() / 1000);
  const authAt = Number(payload.auth_at || payload.iat || nowForAge);
  if (nowForAge - authAt > SESSION_SLIDE_MAX_SECONDS) {
    logEvent('info', 'auth_refresh_session_too_old', { subscriber_hash: payload.sub });
    if (asSession) return withClearedSessionCookie(jsonResponse(200, { authenticated: false }, event));
    return jsonResponse(401, { error: 'Sign in again to continue.' }, event);
  }
  let entitlements = entitlementsForSessionPayload(payload);
  let verifiedUntil = Number(payload.entitlements_verified_until || 0);
  // Sliding sessions must not silently decay entitlements: when the
  // Buttondown verification is stale (or nearly), re-verify using the
  // email the client supplies - accepted only when it hashes to the
  // session subject (self-binding: the client can never act on another
  // address).
  const suppliedEmail = normalizeEmail(body.email);
  const nowSeconds = Math.floor(Date.now() / 1000);
  const verificationStale = verifiedUntil < nowSeconds + 60 * 60 * 24 * 2;
  if (suppliedEmail && emailHash(suppliedEmail) === String(payload.sub) && verificationStale) {
    try {
      const subscriber = await fetchSubscriber(suppliedEmail);
      const status = subscriberStatus(subscriber);
      if (status === 'active' || status === 'premium') {
        entitlements = entitlementsForSubscriber({ email: suppliedEmail, subscriber, status });
        verifiedUntil = nowSeconds + ENTITLEMENT_VERIFICATION_SECONDS;
        logEvent('info', 'auth_refresh_reverified', {
          subscriber_hash: payload.sub,
          entitlements
        });
      } else {
        // The subscription lapsed or vanished: a sliding session must not
        // outlive the subscriber gate. Force the full (gated) sign-in.
        logEvent('info', 'auth_refresh_subscription_lapsed', {
          subscriber_hash: payload.sub,
          subscriber_status: status
        });
        if (asSession) return withClearedSessionCookie(jsonResponse(200, { authenticated: false }, event));
        return jsonResponse(401, { error: 'Your Weekly Thing subscription needs a fresh sign-in.' }, event);
      }
    } catch (error) {
      // Keep the session alive on Buttondown hiccups; entitlements just
      // stay as they were. Outage tolerance, not gate bypass - the next
      // successful re-verification enforces.
      logEvent('warning', 'auth_refresh_reverify_failed', errorFields(error, { subscriber_hash: payload.sub }));
    }
  }
  const claimedPrivileged =
    Array.isArray(payload.entitlements) &&
    payload.entitlements.some(
      (entitlement) => typeof entitlement === 'string' && PRIVILEGED_ENTITLEMENTS.has(entitlement)
    );
  const selfBoundEmail = Boolean(suppliedEmail && emailHash(suppliedEmail) === String(payload.sub));
  if (
    asSession &&
    claimedPrivileged &&
    verifiedUntil < nowSeconds &&
    !selfBoundEmail &&
    !isOwnerSubscriberHash(payload.sub)
  ) {
    // The HttpOnly cookie outlives localStorage, where the self-bound email
    // hint lives. Without that email the verification cannot be renewed, and
    // re-minting here would silently and stickily downgrade a supporting
    // member to reader. A clean re-sign-in beats a quiet demotion.
    logEvent('info', 'auth_session_probe_unverifiable_privileges', { subscriber_hash: payload.sub });
    return withClearedSessionCookie(jsonResponse(200, { authenticated: false }, event));
  }
  const modes = availableConversationModes(entitlements);
  const claims = {
    ...(verifiedUntil > nowSeconds ? { entitlements, entitlements_verified_until: verifiedUntil } : { entitlements }),
    // The original sign-in moment rides every re-mint so the sliding
    // chain has an absolute lifetime.
    auth_at: authAt
  };
  const subscriberHash = String(payload.sub);
  const { sessionId, expiresAt, token } = createSessionTokenForSub(subscriberHash, undefined, claims);
  // Order: write the new row, then mark the old one replaced, then answer.
  // Marking first would leave the reader with a session about to end and no
  // new one if the write after it failed. This way a failure between the two
  // steps leaves the old row as it was and the reader's token still good;
  // the new row is an orphan whose token never left this function, and it
  // expires on its own.
  await recordSessionForSub(sessionId, payload.sub, expiresAt);
  if ((await markSessionRowReplaced(payload.sid)) === 'gone') {
    // A sign-out deleted the row between the check above and here (or its
    // window ran out in that moment). Take back the row just written and
    // answer as for any ended session.
    await deleteSessionRow(sessionId);
    logEvent('info', 'auth_refresh_session_ended_meanwhile', { subscriber_hash: payload.sub });
    return sessionEndedResponse(event, asSession);
  }
  const memory = await getUserMemory(payload.sub);
  logEvent('info', 'auth_refreshed', {
    subscriber_hash: payload.sub,
    entitlements,
    credential_source: credential.source,
    duration_ms: Math.round(performance.now() - start)
  });
  return withSessionCookie(
    jsonResponse(
      200,
      {
        status: 'refreshed',
        ...(asSession ? { authenticated: true } : {}),
        // Bearer callers (qa-real, local dev, the migration shim) get the
        // token back; a cookie-sourced call must never see it in the body -
        // that would hand page script the credential HttpOnly exists to hide.
        ...(credential.source === 'cookie' ? {} : { token, expires_at: expiresAt }),
        entitlements,
        modes,
        profile: {
          ...authProfile(memory),
          entitlements,
          modes
        }
      },
      event
    ),
    token,
    expiresAt
  );
}

async function updateProfile(event: LibrarianHttpEvent, body: JsonRecord, start: number) {
  const payload = verifyToken(resolveSessionToken(event, body).token);
  if (!payload?.sub || !(await sessionAllowedForThingyProfile(payload))) {
    logEvent('info', 'auth_update_profile_rejected');
    return jsonResponse(401, { error: 'Sign in again to continue.' }, event);
  }
  const preferredName = String(body.preferred_name || body.name || '')
    .trim()
    .replace(/\s+/g, ' ')
    .slice(0, 80);
  if (!/^[a-z][a-z .'’-]{0,78}$/i.test(preferredName)) {
    return jsonResponse(400, { error: 'Enter a name Thingy should use.' }, event);
  }
  const blocked = new Set(['hello', 'hi', 'hey', 'there', 'thingy', 'thanks', 'thank', 'yes', 'no', 'ok', 'okay']);
  if (preferredName.split(/\s+/).some((word) => blocked.has(word.toLowerCase()))) {
    return jsonResponse(400, { error: 'Enter a name Thingy should use.' }, event);
  }
  const write = await recordUserPreferredName(payload.sub, preferredName);
  if (!write?.ok) {
    logEvent('warning', 'auth_profile_update_failed', {
      subscriber_hash: payload.sub,
      error: write?.error || 'unknown',
      duration_ms: Math.round(performance.now() - start)
    });
    return jsonResponse(500, { error: 'Thingy could not save that name right now. Please try again.' }, event);
  }
  const memory = write.memory || (await getUserMemory(payload.sub));
  const entitlements = entitlementsForSessionPayload(payload);
  const modes = availableConversationModes(entitlements);
  logEvent('info', 'auth_profile_updated', {
    subscriber_hash: payload.sub,
    has_preferred_name: Boolean(preferredName),
    duration_ms: Math.round(performance.now() - start)
  });
  return jsonResponse(
    200,
    {
      status: 'updated',
      entitlements,
      modes,
      profile: {
        ...authProfile(memory),
        preferred_name: memory?.preferred_name || preferredName,
        entitlements,
        modes
      }
    },
    event
  );
}

async function memoryAccountConversations(sub: string) {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) return [];
  return await loadUserConversationSummaries({
    dynamodb,
    tableName,
    subscriberHash: sub,
    limit: 50,
    logEvent
  });
}

async function dailyQuotaOverview(sub: string, entitlements: string[] = []) {
  const unlimited = isOwnerSubscriberHash(sub);
  // The usage row counts everyone (the owner never touches quota rows),
  // so the panel can show real turns/tokens even on an unlimited account.
  const [chat, usage] = await Promise.all([
    unlimited ? null : readDailyQuota('chat', sub),
    readDailyUsage('chat', sub)
  ]);
  return {
    day: utcDayBucket(),
    unlimited,
    chat_used: chat?.count ?? 0,
    chat_max: unlimited ? null : quotaMaxForEntitlements(chatDailyQuota(), entitlements),
    turns_today: usage.turns,
    tokens_today: usage.tokens
  };
}

async function memoryProfileResponse(
  sub: string,
  event: LibrarianHttpEvent,
  extra: JsonRecord = {},
  entitlements: string[] = []
) {
  const memory = await getUserMemory(sub, { consistent: true });
  const conversations = await memoryAccountConversations(sub);
  const conversationDates = conversations
    .flatMap((conversation) => [conversation.created_at, conversation.updated_at, conversation.last_message_at])
    .filter(Boolean)
    .sort();
  const profile = authProfile(memory);
  const account = {
    first_seen_at: memory?.first_seen_at || '',
    last_seen_at: memory?.last_seen_at || '',
    memory_turn_count: Number(memory?.turn_count || 0),
    conversation_count: conversations.length,
    conversation_turn_count: conversations.reduce((sum, conversation) => sum + Number(conversation.turn_count || 0), 0),
    activity_summary: {
      memory_turn_count: Number(memory?.turn_count || 0),
      conversation_count: conversations.length,
      conversation_turn_count: conversations.reduce(
        (sum, conversation) => sum + Number(conversation.turn_count || 0),
        0
      )
    },
    oldest_conversation_at: conversationDates[0] || '',
    newest_conversation_at: conversationDates.at(-1) || '',
    // The reader's daily chat budget, surfaced in the account panel.
    // (The MCP pool left with the Librarian's own MCP, contract 4.20.0.)
    quota: await dailyQuotaOverview(sub, entitlements),
    // Which model answers this reader's questions - supporters and the
    // owner see their premium routing here (contract 4.2.0, additive).
    chat_model: chatModelForReader(sub, entitlements)
  };
  return jsonResponse(200, { status: 'ok', profile, account, ...extra }, event);
}

async function handleMemory(event: LibrarianHttpEvent, body: JsonRecord, start: number) {
  const payload = verifyToken(resolveSessionToken(event, body).token);
  if (!payload?.sub || !(await sessionAllowedForThingyProfile(payload))) {
    logEvent('info', 'memory_action_rejected');
    return jsonResponse(401, { error: 'Sign in again to continue.' }, event);
  }
  const action = String(body.action || 'get')
    .trim()
    .toLowerCase();
  if (action === 'get') {
    return await memoryProfileResponse(String(payload.sub), event, {}, entitlementsForSessionPayload(payload));
  }
  if (action === 'refresh_profile') {
    // No-op kept so web clients deployed before the synthesized-memory
    // removal get a normal profile back instead of an error.
    return await memoryProfileResponse(
      String(payload.sub),
      event,
      { refreshed: false },
      entitlementsForSessionPayload(payload)
    );
  }
  if (action === 'delete_profile') {
    const result = await deleteThingyProfile(payload.sub);
    if (!result.ok)
      return jsonResponse(500, { error: result.error || 'Thingy could not delete this profile right now.' }, event);
    logEvent('info', 'thingy_profile_delete_requested', {
      subscriber_hash: payload.sub,
      duration_ms: Math.round(performance.now() - start)
    });
    return jsonResponse(200, { status: 'deleted', ok: true, deleted_at: result.deleted_at }, event);
  }
  return jsonResponse(400, { error: 'Unsupported memory action.' }, event);
}

function signinMailLimited(event: LibrarianHttpEvent) {
  return jsonResponse(429, { error: 'Too many sign-in emails for now. Please try again in an hour.' }, event);
}

async function sendLoginMagicLink({
  email,
  subscriber,
  source,
  event,
  start,
  returnPath = ''
}: {
  email: string;
  subscriber: Subscriber;
  source: string;
  event: LibrarianHttpEvent;
  start: number;
  returnPath?: string;
}) {
  const result = await sendLoginCodeEmail({ email, subscriber, source, event, start, returnPath });
  if (result.status === 'rate_limited') {
    return signinMailLimited(event);
  }
  return jsonResponse(
    200,
    {
      status: 'magic_link_sent',
      email: result.email,
      expires_at: result.expiresAt,
      message: 'Check your email for a sign-in link to Thingy.'
    },
    event
  );
}

// Map a shared magic redemption result onto the /auth JSON contract.
async function magicRedeemResponse(result: MagicRedeemResult, event: LibrarianHttpEvent, start: number) {
  if (result.status === 'ok') {
    return authSuccessResponse(result.email, result.subscriber, 'thingy', event, start);
  }
  if (result.status === 'subscriber_unavailable') {
    return jsonResponse(502, { error: 'Could not validate subscriber status right now.' }, event);
  }
  if (result.status === 'not_active') {
    return jsonResponse(403, { status: result.subscriberStatus, error: 'That subscription is not active.' }, event);
  }
  return jsonResponse(400, { status: 'magic_link_invalid', error: 'That sign-in link is invalid or expired.' }, event);
}

async function completeMagicLink(event: LibrarianHttpEvent, body: JsonRecord, start: number) {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) return jsonResponse(500, { error: 'Thingy sign-in is unavailable right now.' }, event);
  const token = validMagicToken(body.login_token || body.magic_token || body.token);
  if (!token) {
    logEvent('info', 'auth_magic_link_invalid_token');
    return jsonResponse(
      400,
      { status: 'magic_link_invalid', error: 'That sign-in link is invalid or expired.' },
      event
    );
  }
  return magicRedeemResponse(await redeemMagicRowByTokenHash(magicTokenHash(token), event), event, start);
}

async function verifyMagicCode(event: LibrarianHttpEvent, body: JsonRecord, start: number) {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) return jsonResponse(500, { error: 'Thingy sign-in is unavailable right now.' }, event);
  const email = normalizeEmail(body.email);
  const code = validMagicCode(body.code);
  const rejected = jsonResponse(
    400,
    {
      status: 'code_invalid',
      error: 'That code is not right or has expired. Check the newest email or request a fresh one.'
    },
    event
  );
  if (!email || !code) return rejected;
  const result = await verifyPendingCode(email, code, event);
  if (result.status === 'rate_limited') {
    return jsonResponse(
      429,
      { error: 'Too many wrong codes today. Use the link in the email, or try again tomorrow.' },
      event
    );
  }
  if (result.status === 'code_invalid') return rejected;
  return magicRedeemResponse(result, event, start);
}

// Subscribe + resend confirmations per address per hour (rate-limit.mts window).
const SUBSCRIBE_ADDRESS_RATE_LIMIT_MAX = 5;

const TURNSTILE_SURFACE: Record<string, TurnstileSurface> = {
  subscribe: 'subscribe',
  resend_confirmation: 'resend',
  check: 'check'
};

/**
 * Buttondown answers a firewalled create with 2xx and files the address as
 * blocked. No confirmation mail goes out, so the reader is told the truth
 * (Jamie, 2026-10-14: "recorded as suspicious and will be reviewed but is
 * not yet subscribed") and the ledger records `blocked`. Jamie reviews
 * Buttondown's blocked list there (the daily digest retired 2026-12-19).
 */
function firewalled(subscriber: unknown) {
  return String((subscriber as { type?: unknown } | null)?.type || '').toLowerCase() === 'blocked';
}

const UNDER_REVIEW_MESSAGE =
  'This email address was flagged as suspicious and has been recorded for review. It isn’t subscribed yet. If it’s yours, email jamie@thingelstad.com.';

function underReview(event: LibrarianHttpEvent) {
  return jsonResponse(200, { status: 'needs_jamie', subscriber_status: 'blocked', error: UNDER_REVIEW_MESSAGE }, event);
}

function turnstileRefusal(event: LibrarianHttpEvent) {
  return jsonResponse(
    403,
    {
      status: 'turnstile_failed',
      // One sentence on every site that shows it (Jamie, 2026-11-28); the
      // jamie@ tail stays where it was until Jamie decides on a fallback.
      error: 'We couldn’t confirm you’re not a bot. Reload the page and try again, or email jamie@thingelstad.com.'
    },
    event
  );
}

async function authHandler(event: LibrarianHttpEvent) {
  const start = performance.now();
  const body = parseBody(event);
  const email = normalizeEmail(body.email);
  const action = String(body.action || 'check')
    .trim()
    .toLowerCase();
  const source = normalizeSource(body.source);
  const attribution = sanitizeAttribution(body.attribution);
  const hashedEmail = email ? emailHash(email) : undefined;

  // Signing in (Thingy's `check` and the code) has the one sign-in standard's
  // limits instead (shared/signin-limits.mts), so this cap never stops a
  // sign-in the standard would allow.
  const signingIn = action === 'verify_code' || (action === 'check' && source === 'thingy');
  const authLimit = Number(process.env.AUTH_RATE_LIMIT_MAX || AUTH_RATE_LIMIT_MAX);
  if (!signingIn && !(await checkRateLimit(`auth#${clientIdentityHash(event)}`, authLimit))) {
    logEvent('warning', 'auth_rate_limited', { email_hash: hashedEmail });
    return jsonResponse(429, { error: 'Too many access attempts. Please try again later.' }, event);
  }
  if (
    ![
      'check',
      'subscribe',
      'resend_confirmation',
      'complete_magic_link',
      'verify_code',
      'refresh_session',
      'session',
      'sign_out',
      'update_profile'
    ].includes(action)
  ) {
    logEvent('info', 'auth_rejected_invalid_action', { email_hash: hashedEmail, action });
    return jsonResponse(400, { error: 'Unsupported subscriber action.' }, event);
  }

  if (action === 'verify_code') {
    return verifyMagicCode(event, body, start);
  }
  if (action === 'complete_magic_link') {
    return await completeMagicLink(event, body, start);
  }

  if (action === 'refresh_session') {
    return await refreshSession(event, body, start);
  }

  if (action === 'session') {
    return await refreshSession(event, body, start, true);
  }

  if (action === 'sign_out') {
    // A cross-site form can POST here but cannot attach the contract header;
    // requiring it closes the forced-logout nuisance without a CSRF token.
    if (!normalizeHeaders(event.headers || {})['x-librarian-contract-version']) {
      return jsonResponse(400, { error: 'Unsupported subscriber action.' }, event);
    }
    // Revoke server-side: the refresh/probe path checks this row, so a
    // signed-out token can no longer be slid into a fresh one (audit A1).
    const signOutPayload = verifyToken(resolveSessionToken(event, body).token);
    if (signOutPayload?.sid) await deleteSessionRow(signOutPayload.sid);
    logEvent('info', 'auth_signed_out');
    return withClearedSessionCookie(jsonResponse(200, { status: 'signed_out' }, event));
  }

  if (action === 'update_profile') {
    return await updateProfile(event, body, start);
  }

  if (!EMAIL_RE.test(email)) {
    logEvent('info', 'auth_rejected_invalid_email', { email_hash: hashedEmail });
    return jsonResponse(400, { error: 'Enter a valid email address.' }, event);
  }

  // Subscribe and resend mail Buttondown's confirmation to whatever address
  // was typed, and each repeat for an unconfirmed address is another email
  // to that inbox. The IP limit above does nothing against a bot spread
  // over many IPs aiming at one victim, so the address has its own.
  if (action === 'subscribe' || action === 'resend_confirmation') {
    const addressLimit = Number(process.env.SUBSCRIBE_ADDRESS_RATE_LIMIT_MAX || SUBSCRIBE_ADDRESS_RATE_LIMIT_MAX);
    if (!(await checkRateLimit(`subscribe#address:${hashedEmail}`, addressLimit))) {
      logEvent('warning', 'auth_subscribe_address_rate_limited', { email_hash: hashedEmail, action });
      return jsonResponse(429, { error: 'Too many attempts for that address. Please try again in an hour.' }, event);
    }
  }

  // Every action below can send mail to the typed address, so a person must
  // have asked (shared/turnstile.mts). The mode is the site's: the weekly
  // website's forms enforce (2026-10-20) and so does Thingy's sign-in
  // (2026-12-24).
  const turnstile = await checkTurnstile({
    token: turnstileTokenFrom(body),
    event,
    emailHash: hashedEmail || '',
    surface: TURNSTILE_SURFACE[action] || 'check',
    site: turnstileSiteForSource(source),
    source: sourceForLog(body.source)
  });

  if (action === 'subscribe') {
    // The address is in the ledger before Buttondown hears about it, so a
    // reader who asked to subscribe is never lost to whatever happens next
    // (shared/subscribe-ledger.mts).
    const ledger = await recordAttempt({
      email,
      source,
      campaign_ref: attribution?.ref,
      turnstile: turnstile.result
    });
    if (!turnstile.allowed) {
      await recordOutcome(ledger, 'turnstile_refused', { detail: turnstile.codes.join(',') });
      return turnstileRefusal(event);
    }

    // The address may already exist — a previously-unsubscribed reader
    // coming back, or someone re-entering a live address. Creating over an
    // existing record is a Buttondown error, and it was the dead end behind
    // "Could not add that email right now" (Eric's report, 2026-09-04).
    let existing;
    try {
      existing = await fetchSubscriber(email);
    } catch (error) {
      logEvent('error', 'buttondown_lookup_failed', {
        email_hash: hashedEmail,
        error_type: errorName(error),
        ...buttondownErrorFields(error)
      });
      await recordOutcome(ledger, 'lookup_failed', buttondownErrorFields(error));
      return jsonResponse(502, { error: 'Could not validate subscriber status right now.' }, event);
    }
    const existingStatus = subscriberStatus(existing);

    if (existingStatus === 'active' || existingStatus === 'premium') {
      logEvent('info', 'auth_subscribe_already_subscribed', {
        email_hash: hashedEmail,
        subscriber_status: existingStatus
      });
      await recordOutcome(ledger, 'already_subscribed');
      return jsonResponse(
        200,
        {
          status: 'already_subscribed',
          subscriber_status: existingStatus,
          message: 'That email is already subscribed to the Weekly Thing.'
        },
        event
      );
    }

    if (existingStatus === 'unconfirmed') {
      // They exist but never confirmed: a fresh reminder, not a new record.
      try {
        await sendSubscriberReminder(email);
        logEvent('info', 'auth_subscribe_reminder_resent', { email_hash: hashedEmail });
        await recordOutcome(ledger, 'reminder_resent');
        return jsonResponse(
          200,
          {
            status: 'subscribed',
            subscriber_status: existingStatus,
            message: 'Check your inbox to confirm your subscription.'
          },
          event
        );
      } catch (error) {
        logEvent('error', 'buttondown_subscriber_reminder_failed', {
          email_hash: hashedEmail,
          error_type: errorName(error),
          ...buttondownErrorFields(error)
        });
        await recordOutcome(ledger, 'reminder_failed', buttondownErrorFields(error));
        return jsonResponse(502, { error: 'Could not send the confirmation email right now.' }, event);
      }
    }

    if (existingStatus === 'inactive') {
      const existingType = String(existing?.type || '').toLowerCase();
      if (existingType === 'blocked') {
        // Already caught by the firewall and waiting for Jamie's review.
        logEvent('info', 'auth_subscribe_already_blocked', { email_hash: hashedEmail });
        await recordOutcome(ledger, 'blocked', { detail: 'already blocked' });
        return underReview(event);
      }
      if (existingType !== 'unsubscribed') {
        // disabled / undeliverable states cannot be revived over the API.
        logEvent('warning', 'auth_resubscribe_unavailable', { email_hash: hashedEmail, subscriber_type: existingType });
        await recordOutcome(ledger, 'resubscribe_unavailable', { detail: `type ${existingType}` });
        return jsonResponse(
          200,
          {
            status: 'resubscribe_unavailable',
            error: 'That email can’t be re-added automatically — please reach out to Jamie directly.'
          },
          event
        );
      }
      try {
        // Double-opt-in: Buttondown moves them to pending and sends a fresh
        // confirmation email; nothing resumes until they confirm.
        const subscriber = await resubscribeSubscriber(email);
        logEvent('info', 'auth_resubscribe_completed', {
          email_hash: hashedEmail,
          subscriber_status: subscriberStatus(subscriber),
          subscriber_source: source
        });
        await recordOutcome(ledger, 'resubscribed');
        return jsonResponse(
          200,
          {
            status: 'subscribed',
            subscriber_status: 'unconfirmed',
            message: 'Check your inbox to confirm your subscription.'
          },
          event
        );
      } catch (error) {
        logEvent('error', 'buttondown_subscriber_resubscribe_failed', {
          email_hash: hashedEmail,
          error_type: errorName(error),
          ...buttondownErrorFields(error)
        });
        await recordOutcome(ledger, 'create_failed', buttondownErrorFields(error));
        return jsonResponse(502, { error: 'Could not re-add that email right now.' }, event);
      }
    }

    const subscribed = (subscriber: Awaited<ReturnType<typeof createSubscriber>>, revived: boolean) => {
      const status = subscriberStatus(subscriber);
      logEvent('info', revived ? 'auth_subscribe_revived' : 'auth_subscribe_completed', {
        email_hash: hashedEmail,
        subscriber_status: status,
        subscriber_source: source,
        campaign_ref: attribution?.ref || null,
        firewalled: firewalled(subscriber)
      });
      if (firewalled(subscriber)) return underReview(event);
      return jsonResponse(
        200,
        {
          status: 'subscribed',
          subscriber_status: status,
          message: 'Check your inbox to confirm your subscription.'
        },
        event
      );
    };

    try {
      const subscriber = await createSubscriber(email, event, source, attribution);
      await recordOutcome(ledger, firewalled(subscriber) ? 'blocked' : 'subscribed');
      return subscribed(subscriber, false);
    } catch (error) {
      if (!isSuppressedError(error)) {
        // The machinery's fault — Buttondown down, a timeout — and it may
        // clear. The reader is told to try again; the ledger has the address.
        logEvent('error', 'buttondown_subscriber_create_failed', {
          email_hash: hashedEmail,
          subscriber_source: source,
          error_type: errorName(error),
          ...buttondownErrorFields(error)
        });
        await recordOutcome(ledger, 'create_failed', buttondownErrorFields(error));
        return jsonResponse(502, { error: 'Could not add that email right now. Please try again in a minute.' }, event);
      }

      // Buttondown refused the address: it was on the list before. The
      // lookup shows nothing for a suppressed address, so this is the first
      // we hear of it. A plain unsubscribe revives with the collision header;
      // a bounce, complaint, or firewall block does not, and that is Jamie's
      // to sort out by hand — the reader is told so, in words, instead of
      // being bounced to Buttondown's dead-end page (Patrick, 2026-09-20).
      try {
        const subscriber = await createSubscriber(email, event, source, attribution, { revive: true });
        await recordOutcome(ledger, firewalled(subscriber) ? 'blocked' : 'resubscribed', buttondownErrorFields(error));
        return subscribed(subscriber, true);
      } catch (retryError) {
        logEvent('warning', 'auth_subscribe_needs_jamie', {
          email_hash: hashedEmail,
          subscriber_source: source,
          error_type: errorName(retryError),
          ...buttondownErrorFields(retryError)
        });
        await recordOutcome(ledger, 'suppressed', buttondownErrorFields(retryError));
        return jsonResponse(
          200,
          {
            status: 'needs_jamie',
            error:
              'That address was on the list before and can’t be re-added automatically. Email jamie@thingelstad.com and I’ll add you by hand.'
          },
          event
        );
      }
    }
  }

  if (!turnstile.allowed) return turnstileRefusal(event);

  if (action === 'resend_confirmation') {
    try {
      await sendSubscriberReminder(email);
      return jsonResponse(
        200,
        { status: 'reminder_sent', message: 'Confirmation email sent. Check your inbox.' },
        event
      );
    } catch (error) {
      logEvent('error', 'buttondown_subscriber_reminder_failed', {
        email_hash: hashedEmail,
        error_type: errorName(error),
        ...buttondownErrorFields(error)
      });
      return jsonResponse(
        502,
        {
          status: 'reminder_unavailable',
          error: 'Could not resend the confirmation email right now. Please look for the original confirmation email.'
        },
        event
      );
    }
  }

  if (source === 'thingy' && !(await signinNetworkAllowed(event))) {
    logEvent('warning', 'auth_magic_link_rate_limited', { email_hash: hashedEmail, limit: 'network' });
    return signinMailLimited(event);
  }

  let subscriber;
  try {
    subscriber = await fetchSubscriber(email);
  } catch (error) {
    logEvent('error', 'buttondown_lookup_failed', { email_hash: hashedEmail, error_type: errorName(error) });
    return jsonResponse(502, { error: 'Could not validate subscriber status right now.' }, event);
  }

  const status = subscriberStatus(subscriber);
  if (status === 'not_found') {
    logEvent('info', 'auth_subscriber_not_found', { email_hash: hashedEmail });
    return jsonResponse(200, { status, message: 'That email is not subscribed. Would you like to be added?' }, event);
  }
  if (status === 'unconfirmed') {
    logEvent('info', 'auth_subscriber_unconfirmed', { email_hash: hashedEmail });
    return jsonResponse(200, { status, message: 'Please confirm your email before using Thingy.' }, event);
  }
  if (status === 'inactive') {
    logEvent('info', 'auth_subscriber_inactive', { email_hash: hashedEmail, firewalled: firewalled(subscriber) });
    // A firewalled address was never a reader: say it is under review rather
    // than offering a resubscribe that can only end in the same answer.
    if (firewalled(subscriber)) {
      return jsonResponse(403, { status, under_review: true, error: UNDER_REVIEW_MESSAGE }, event);
    }
    return jsonResponse(403, { status, error: 'That subscription is not active.' }, event);
  }
  if (source !== 'thingy') {
    // The Weekly Thing forms ask only "is this address subscribed?" and
    // answer `active` with "you're already subscribed" (members: on to
    // checkout). Only Thingy signs in. From June to 2026-10-14 every
    // subscriber who typed their address into a weekly form, and every
    // returning visitor to /members/, was mailed a Thingy sign-in link.
    logEvent('info', 'auth_subscriber_status_only', {
      email_hash: hashedEmail,
      subscriber_status: status,
      subscriber_source: source
    });
    return jsonResponse(200, { status, message: 'That email is already subscribed to the Weekly Thing.' }, event);
  }
  try {
    return await sendLoginMagicLink({
      email,
      subscriber,
      source,
      event,
      start,
      returnPath: String(body.return_path || '')
    });
  } catch (error) {
    logEvent('error', 'auth_magic_link_send_failed', errorFields(error, { email_hash: hashedEmail }));
    return jsonResponse(502, { error: 'Could not send a sign-in email right now.' }, event);
  }
}

function healthHandler(event: LibrarianHttpEvent) {
  return jsonResponse(
    200,
    {
      ok: true,
      service: 'weekly-thing-librarian-auth',
      model: agentModel(),
      contract_version: LIBRARIAN_CONTRACT_VERSION,
      ...buildInfo(),
      // Each sign-in page's Turnstile mode (2026-12-02), so a page drawn
      // elsewhere (Thingy's sign-in) can hold its button where a post
      // without a token would be refused (enforce) and free it where it would
      // not (observe). Not a secret: anyone learns it by posting. weekly
      // and thingy only: Release Notes' server has no page and always
      // observes, and the MCP's sign-in page left with the Librarian's own
      // MCP (2026-12-06).
      turnstile_modes: turnstileModes()
    },
    event
  );
}

export async function handleAuthRequest(
  event: LibrarianHttpEvent,
  context: { awsRequestId?: string } = {}
): Promise<LibrarianHttpResponse> {
  try {
    await loadRuntimeSecrets();
  } catch {
    // Logged by the loader; nothing here may run without its keys.
    return jsonResponse(503, { error: 'The Librarian is temporarily unavailable. Try again shortly.' }, event);
  }
  const start = performance.now();
  const summary = eventSummary(event, context);
  logEvent('info', 'request_started', summary, 'weekly-thing-librarian-auth');
  let response: LibrarianHttpResponse;
  try {
    const { method, path } = methodAndPath(event);
    const retired = retiredMcpResponse(event, method, path);
    if (!supportsRequestedContract(event.headers || {})) {
      response = jsonResponse(
        409,
        {
          error: 'This Thingy client uses an unsupported Librarian contract version.',
          contract_version: LIBRARIAN_CONTRACT_VERSION
        },
        event
      );
    } else if (method === 'OPTIONS') {
      response = jsonResponse(204, {}, event);
    } else if (method === 'GET' && path.endsWith('/health')) {
      response = healthHandler(event);
    } else if (method === 'GET' && (path === '/' || path === '')) {
      // A pointer for the bare domain: the archive API behind Thingy, and
      // where the thingelstad.com MCP lives now (auth/mcp-moved.mts).
      response = librarianHomePage();
    } else if (
      method === 'GET' &&
      (path.endsWith('/favicon.ico') || path.endsWith('/apple-touch-icon.png') || path.endsWith('/favicon.png'))
    ) {
      response = {
        statusCode: 302,
        headers: {
          location: 'https://thingy.thingelstad.com/img/thingy.png',
          'cache-control': 'public, max-age=86400'
        },
        body: ''
      };
    } else if (method === 'POST' && path.endsWith('/auth')) {
      response = await authHandler(event);
    } else if (method === 'POST' && path.endsWith('/memory')) {
      response = await handleMemory(event, parseBody(event), start);
    } else if (method === 'POST' && path.endsWith('/conversations')) {
      response = await handleUserConversations(event, parseBody(event), { start, entitlementsForSessionPayload });
    } else if (method === 'GET' && /\/share\/[^/]+$/.test(path)) {
      // Public read-only shared-conversation snapshot; auth is the
      // unguessable token itself (see conversation-routes.mts).
      response = await handleSharedConversationView(event, path.slice(path.lastIndexOf('/') + 1), start);
    } else if (retired) {
      // The retired MCP's addresses (/mcp, /authorize, /register, /token)
      // answer that it moved, never with a redirect. Its OAuth and MCP
      // discovery documents under /.well-known are gone: a plain 404 below.
      response = retired;
    } else {
      response = jsonResponse(404, { error: 'Not found.' }, event);
    }
  } catch (error) {
    logEvent('error', 'request_failed', errorFields(error, summary), 'weekly-thing-librarian-auth');
    response = jsonResponse(500, { error: 'Thingy is unavailable right now.' }, event);
  }
  response.headers = { ...(response.headers || {}), 'x-request-id': summary.request_id || '' };
  logEvent(
    'info',
    'request_completed',
    {
      ...summary,
      status_code: response.statusCode,
      duration_ms: Math.round(performance.now() - start)
    },
    'weekly-thing-librarian-auth'
  );
  return response;
}

export async function handler(event: LibrarianHttpEvent, context: { awsRequestId?: string } = {}) {
  return handleAuthRequest(event, context);
}
