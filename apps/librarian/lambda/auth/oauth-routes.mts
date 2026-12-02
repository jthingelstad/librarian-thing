import { fetchSubscriber, subscriberStatus } from '../shared/buttondown.mjs';
import { entitlementsForSubscriber, isOwnerSubscriberHash } from '../shared/conversation-modes.mjs';
import { htmlResponse, methodAndPath, normalizeHeaders, parseBody } from '../shared/http.mjs';
import type { LibrarianHttpEvent, LibrarianHttpResponse } from '../shared/http.mjs';
import { errorFields, logEvent } from '../shared/logging.mjs';
import { validMagicCode } from '../shared/magic-link.mjs';
import { recordMcpConnection } from '../shared/mcp-connections.mjs';
import { clientIdentityHash, sendLoginCodeEmail, verifyPendingCode } from '../shared/magic-login.mjs';
import type { MembershipCheck, OauthClient, OauthPending } from '../shared/oauth-store.mjs';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  createAuthCode,
  createClient,
  createPendingAuthorization,
  deletePending,
  getClient,
  getPending,
  mintTokens,
  normalizeScope,
  OAUTH_SCOPES,
  oauthIssuer,
  redeemAuthCode,
  redeemRefreshToken,
  sanitizeClientName,
  updatePending,
  validateRedirectUris,
  validCodeChallenge,
  validCodeVerifier,
  validState,
  verifyPkce
} from '../shared/oauth-store.mjs';
import { checkRateLimit } from '../shared/rate-limit.mjs';
import {
  checkTurnstile,
  turnstileClientReport,
  turnstileMode,
  turnstileSiteKey,
  turnstileTokenFrom
} from '../shared/turnstile.mjs';
import {
  AUTHORIZE_TURNSTILE_JS_HASH,
  AUTHORIZE_TURNSTILE_STYLE,
  turnstileScriptHtml,
  turnstileSlotHtml
} from './authorize-turnstile.mjs';
import { consumeDailyQuotaStrict } from '../shared/quota.mjs';
import { emailHash, normalizeEmail } from '../shared/session.mjs';

// OAuth 2.1 authorization server for the Librarian MCP surface (Phase 2).
// Public clients only (PKCE, no client secrets). The authorize flow verifies
// the reader with the same emailed sign-in code Thingy uses.

const REGISTER_RATE_LIMIT_MAX = 10;
const TOKEN_RATE_LIMIT_MAX = 120;
const EMAIL_RE = /^[^@\s]+@[^@\s]+\.[^@\s]+$/;
const DEFAULT_CLIENT_NAME = 'MCP client';
/** The email step's widget action; shared/turnstile.mts `EXPECTED_WIDGETS` holds it. */
const MCP_TURNSTILE_ACTION = 'mcp-signin';

type JsonRecord = Record<string, unknown>;

export { oauthIssuer };

// RFC 8414 authorization server metadata.
export function authorizationServerMetadata() {
  const issuer = oauthIssuer();
  return {
    issuer,
    authorization_endpoint: `${issuer}/authorize`,
    token_endpoint: `${issuer}/token`,
    registration_endpoint: `${issuer}/register`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    authorization_response_iss_parameter_supported: true,
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: OAUTH_SCOPES
  };
}

const PROTECTED_RESOURCE_WELL_KNOWN = '/.well-known/oauth-protected-resource';
// The protected resources this server names in RFC 9728's path-suffixed
// form (section 3.1): only the MCP door.
const PROTECTED_RESOURCE_PATHS = ['/mcp'];

/**
 * The resource identifier a metadata request asks about, or null when the
 * path is not a protected-resource metadata URL. The bare well-known URL
 * (and the older `/mcp/.well-known/...` spelling clients also try) describe
 * the host; RFC 9728's `/.well-known/oauth-protected-resource/mcp` describes
 * `<issuer>/mcp`, and its `resource` must be exactly that (section 3.3).
 */
export function protectedResourceFor(path: string): string | null {
  const issuer = oauthIssuer();
  if (path.endsWith(PROTECTED_RESOURCE_WELL_KNOWN)) return issuer;
  if (path.startsWith(`${PROTECTED_RESOURCE_WELL_KNOWN}/`)) {
    const suffix = path.slice(PROTECTED_RESOURCE_WELL_KNOWN.length);
    if (PROTECTED_RESOURCE_PATHS.includes(suffix)) return `${issuer}${suffix}`;
  }
  return null;
}

// RFC 9728 protected resource metadata.
export function protectedResourceMetadata(resource = oauthIssuer()) {
  const issuer = oauthIssuer();
  return {
    resource,
    authorization_servers: [issuer],
    bearer_methods_supported: ['header'],
    scopes_supported: OAUTH_SCOPES
  };
}

// Plain JSON responses for the OAuth protocol endpoints. Deliberately not
// jsonResponse: no CORS headers and no Thingy contract header belong here.
function oauthJson(statusCode: number, payload: unknown, headers: Record<string, string> = {}): LibrarianHttpResponse {
  return {
    statusCode,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      pragma: 'no-cache',
      ...headers
    },
    body: JSON.stringify(payload)
  };
}

function tokenError(error: string, description?: string) {
  return oauthJson(400, { error, ...(description ? { error_description: description } : {}) });
}

/**
 * The client id of a token request: the body's client_id, or HTTP Basic
 * (RFC 6749 2.3.1, both halves form-encoded). Clients here are public, so a
 * Basic secret must be empty - AWS DevOps Agent's 3LO sends `client_id:`
 * this way when its client secret is left blank. Null means the header was
 * malformed, carried a secret, or disagreed with the body.
 */
export function tokenRequestClientId(event: LibrarianHttpEvent, body: JsonRecord): string | null {
  const bodyClientId = String(body.client_id || '');
  const authorization = normalizeHeaders(event.headers || {}).authorization || '';
  const basic = /^Basic\s+([A-Za-z0-9+/]+={0,2})\s*$/i.exec(authorization);
  if (!basic) return bodyClientId;
  const decoded = Buffer.from(basic[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon < 0) return null;
  let clientId;
  let secret;
  try {
    const formDecode = (value: string) => decodeURIComponent(value.replace(/\+/g, ' '));
    clientId = formDecode(decoded.slice(0, colon));
    secret = formDecode(decoded.slice(colon + 1));
  } catch {
    return null;
  }
  if (!clientId || secret || (bodyClientId && bodyClientId !== clientId)) return null;
  return clientId;
}

function invalidClient(description = 'Clients are public: send client_id with an empty secret, or in the body.') {
  return oauthJson(
    401,
    {
      error: 'invalid_client',
      error_description: description
    },
    { 'www-authenticate': 'Basic realm="librarian"' }
  );
}

// The membership re-check a refresh runs once entitlements are nine days
// old: Buttondown is asked about the email stored on the connection, as the
// web session's refresh does. The owner is never re-checked.
export const checkConnectionMembership: MembershipCheck = async (membership) => {
  if (isOwnerSubscriberHash(membership.subscriberHash)) {
    return { status: 'verified', entitlements: membership.entitlements };
  }
  try {
    const subscriber = await fetchSubscriber(membership.email);
    const status = subscriberStatus(subscriber);
    if (status !== 'active' && status !== 'premium') return { status: 'lapsed', subscriberStatus: status };
    const entitlements = entitlementsForSubscriber({ email: membership.email, subscriber, status });
    logEvent('info', 'oauth_refresh_reverified', { subscriber_hash: membership.subscriberHash, entitlements });
    return { status: 'verified', entitlements };
  } catch (error) {
    // Outage tolerance, not a gate bypass: the next refresh asks again.
    logEvent(
      'warning',
      'oauth_refresh_reverify_failed',
      errorFields(error, { subscriber_hash: membership.subscriberHash })
    );
    return { status: 'unavailable' };
  }
};

export function handleOauthMetadata(event: LibrarianHttpEvent) {
  const { path } = methodAndPath(event);
  const resource = protectedResourceFor(path);
  const payload = resource ? protectedResourceMetadata(resource) : authorizationServerMetadata();
  return oauthJson(200, payload, { 'cache-control': 'public, max-age=300' });
}

// --- Dynamic client registration (RFC 7591 subset) -------------------------

export async function handleRegister(event: LibrarianHttpEvent) {
  if (!(await checkRateLimit(`oauth#register:${clientIdentityHash(event)}`, REGISTER_RATE_LIMIT_MAX))) {
    logEvent('warning', 'oauth_register_rate_limited', {});
    return oauthJson(429, { error: 'invalid_client_metadata', error_description: 'Too many registrations.' });
  }
  const registerPool = await consumeDailyQuotaStrict('oauth_register', 'global', 20);
  if (!registerPool.allowed) {
    logEvent('warning', 'oauth_register_global_capped', {});
    return oauthJson(429, { error: 'invalid_client_metadata', error_description: 'Too many registrations today.' });
  }
  const body = parseBody(event);
  const redirectUris = validateRedirectUris(body.redirect_uris);
  if (!redirectUris) {
    logEvent('info', 'oauth_register_rejected', { reason: 'invalid_redirect_uris' });
    return oauthJson(400, {
      error: 'invalid_redirect_uri',
      error_description:
        'redirect_uris must be 1-5 absolute https URLs (http is allowed only for localhost or 127.0.0.1).'
    });
  }
  const clientName = sanitizeClientName(body.client_name) || DEFAULT_CLIENT_NAME;
  const client = await createClient({ clientName, redirectUris });
  return oauthJson(201, {
    client_id: client.clientId,
    client_name: client.clientName,
    redirect_uris: client.redirectUris,
    token_endpoint_auth_method: 'none'
  });
}

// --- Authorize pages -------------------------------------------------------

function escapeHtml(value: string) {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// Minimal page shell matching Thingy's sign-in look: dark-friendly, the
// Thingy robot, system font stack. All styling inline; CSP forbids scripts,
// but for the email step's own Turnstile script, allowed by its hash.
function pageHtml(title: string, inner: string, extraStyle = '') {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${escapeHtml(title)}</title>
<style>
/* Thingy's design tokens, mirrored from the site's thingy-base.css so the
   sign-in flow matches the product it fronts. */
:root { color-scheme: light dark;
  --bg: #f6f8f5; --surface: #fff; --text: #17211f; --text-soft: #3f4f4a; --text-muted: #596a64;
  --accent: #14776f; --border: #dfe7e3; }
@media (prefers-color-scheme: dark) { :root {
  --bg: #101716; --surface: #17211f; --text: #eaf0ed; --text-soft: #bcc8c3; --text-muted: #899791;
  --accent: #65c8bc; --border: #2c3a36; } }
body { margin: 0; min-height: 100vh; display: flex; align-items: center; justify-content: center;
  background: var(--bg); color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; }
.card { width: min(92vw, 24rem); background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 2rem; box-sizing: border-box; text-align: center; }
img.robot { width: 72px; height: 72px; }
h1 { font-size: 1.2rem; margin: 0.75rem 0 0.5rem; }
p { font-size: 0.95rem; line-height: 1.45; margin: 0.5rem 0 1rem; color: var(--text-soft); }
.muted { color: var(--text-muted); font-size: 0.85rem; }
.error { color: #b3402a; font-size: 0.9rem; margin: 0.5rem 0 1rem; }
input { width: 100%; box-sizing: border-box; font-size: 1rem; padding: 0.6rem 0.7rem; border: 1px solid var(--border); border-radius: 8px; margin-bottom: 1rem; font-family: inherit; background: var(--surface); color: var(--text); }
input.code { text-align: center; letter-spacing: 0.4em; font-variant-numeric: tabular-nums; }
button { width: 100%; font-size: 1rem; padding: 0.65rem; border: 0; border-radius: 8px; background: var(--accent); color: #fff; cursor: pointer; }
@media (prefers-color-scheme: dark) { button { color: #0d1513; } }
button.secondary { background: transparent; color: inherit; border: 1px solid var(--border); margin-top: 0.6rem; }
form { margin: 0; }
${extraStyle ? `${extraStyle}\n` : ''}</style>
</head>
<body>
<main class="card">
<img class="robot" src="https://thingy.thingelstad.com/img/thingy.png" alt="Thingy">
${inner}
</main>
</body>
</html>
`;
}

function hiddenPendingField(pendingId: string) {
  return `<input type="hidden" name="pending" value="${escapeHtml(pendingId)}">`;
}

function errorPage(statusCode: number, title: string, message: string) {
  return htmlResponse(statusCode, pageHtml(title, `<h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p>`));
}

// Remember the VERIFIED email in a first-party cookie so repeat
// connector authorizations prefill instead of retyping. HttpOnly (the
// server renders it into the form; no script access), Secure,
// SameSite=Lax (sent on the top-level navigation from the client app),
// path-scoped to /authorize, 180 days. Set only after a code proves
// ownership; always editable in the form.
const EMAIL_COOKIE = 'thingy_email';
const EMAIL_COOKIE_MAX_AGE = 180 * 24 * 60 * 60;

export function rememberedEmailFromEvent(event: LibrarianHttpEvent): string {
  const jar = Array.isArray((event as { cookies?: string[] }).cookies)
    ? (event as { cookies?: string[] }).cookies!
    : String((event.headers || {}).cookie || '').split(';');
  for (const entry of jar) {
    const [name, ...rest] = String(entry || '')
      .trim()
      .split('=');
    if (name === EMAIL_COOKIE) {
      const value = normalizeEmail(decodeURIComponent(rest.join('=')));
      if (/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(value)) return value;
    }
  }
  return '';
}

function emailCookie(email: string): string {
  return `${EMAIL_COOKIE}=${encodeURIComponent(email)}; Path=/authorize; Max-Age=${EMAIL_COOKIE_MAX_AGE}; Secure; HttpOnly; SameSite=Lax`;
}

// The email step sends a code, so it carries Cloudflare Turnstile
// (auth/authorize-turnstile.mts has the design, 2026-12-02): the widget is
// always shown, and the page's script holds the button until it gives a
// token. The server tells the page this site's mode: `data-hold` in enforce,
// where a post without a token would be refused, so the button stays held
// when the check can't run; in observe it comes free with the reason. In
// `off` no widget and no script are drawn. Without scripts the form posts as
// drawn, saying `no-script`.
function emailStepPage(pendingId: string, clientName: string, errorMessage = '', rememberedEmail = '') {
  const mode = turnstileMode('mcp');
  const widget = mode !== 'off';
  const inner = `<h1>Connect ${escapeHtml(clientName)}</h1>
<p>Sign in with your Weekly Thing subscriber email to unlock Jamie&rsquo;s full archive &mdash; newsletter, blog, and podcast. Thingy will email you a six-digit code.</p>
${errorMessage ? `<p class="error">${escapeHtml(errorMessage)}</p>` : ''}
<form method="post" action="authorize"${widget ? ' data-turnstile' : ''}>
${hiddenPendingField(pendingId)}
<input type="hidden" name="step" value="email">
<input type="email" name="email" placeholder="you@example.com" autocomplete="email" value="${escapeHtml(rememberedEmail)}" required autofocus>
${widget ? turnstileSlotHtml(turnstileSiteKey(), MCP_TURNSTILE_ACTION, mode === 'enforce') + '\n' : ''}<button type="submit">Email me a code</button>
</form>${widget ? `\n${turnstileScriptHtml()}` : ''}`;
  if (!widget) return htmlResponse(200, pageHtml('Sign in to Thingy', inner));
  return htmlResponse(
    200,
    pageHtml('Sign in to Thingy', inner, AUTHORIZE_TURNSTILE_STYLE),
    {},
    {
      turnstile: true,
      scriptHashes: [AUTHORIZE_TURNSTILE_JS_HASH]
    }
  );
}

function codeStepPage(pendingId: string, email: string, errorMessage = '') {
  const inner = `<h1>Enter your code</h1>
<p>We sent a six-digit code to <strong>${escapeHtml(email)}</strong>. It expires in a few minutes.</p>
${errorMessage ? `<p class="error">${escapeHtml(errorMessage)}</p>` : ''}
<form method="post" action="authorize">
${hiddenPendingField(pendingId)}
<input type="hidden" name="step" value="code">
<input class="code" type="text" name="code" inputmode="numeric" autocomplete="one-time-code" pattern="[0-9]{6}" maxlength="6" placeholder="000000" required autofocus>
<button type="submit">Verify</button>
</form>`;
  return htmlResponse(200, pageHtml('Enter your code', inner));
}

function consentPage(pendingId: string, clientName: string, scope: string) {
  const inner = `<h1>Allow ${escapeHtml(clientName)}?</h1>
<p><strong>${escapeHtml(clientName)}</strong> wants to search and read Jamie Thingelstad&rsquo;s public archive as you &mdash; The Weekly Thing, the blog, and the Another Thing podcast.</p>
<p class="muted">Scope: ${escapeHtml(scope)}</p>
<form method="post" action="authorize">
${hiddenPendingField(pendingId)}
<input type="hidden" name="step" value="approve">
<button type="submit" name="decision" value="approve">Allow</button>
<button class="secondary" type="submit" name="decision" value="deny">Deny</button>
</form>
<p class="muted">After you click Allow, this window hands off to the app - it may close or show the app's site.</p>`;
  return htmlResponse(200, pageHtml('Approve access', inner));
}

// Buttondown could not be asked. The reader sees the same page, but it
// answers 502, as /auth does for the same failure, so the sign-in alarm
// (web-auth's live 5xx count) sees the connector's failures too (Jamie,
// 2026-11-03).
function lookupFailedPage(page: LibrarianHttpResponse): LibrarianHttpResponse {
  return { ...page, statusCode: 502 };
}

function redirectWithParams(redirectUri: string, params: Record<string, string>): LibrarianHttpResponse {
  const url = new URL(redirectUri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== '') url.searchParams.set(key, value);
  }
  return {
    // 303 See Other: the POST is done; fetch the redirect target with GET.
    // Removes any browser ambiguity about re-posting the consent form.
    statusCode: 303,
    headers: { location: url.toString(), 'cache-control': 'no-store' },
    body: ''
  };
}

function authorizeErrorRedirect(redirectUri: string, error: string, state: string, description = '') {
  return redirectWithParams(redirectUri, { error, error_description: description, state });
}

function queryParams(event: LibrarianHttpEvent): JsonRecord {
  if (event.queryStringParameters) return { ...event.queryStringParameters };
  return Object.fromEntries(new URLSearchParams(event.rawQueryString || ''));
}

// Every request in the flow re-validates client_id and the exact registered
// redirect_uri. Requests with an unverified redirect_uri get an HTML error
// page and are never redirected.
async function loadValidatedClient(clientId: unknown, redirectUri: unknown) {
  const client = await getClient(String(clientId || ''));
  if (!client) return null;
  const uri = String(redirectUri || '');
  if (!client.redirectUris.includes(uri)) return null;
  return client;
}

const AUTHORIZE_RATE_LIMIT_MAX = 30;
// The email step sends a code. A pending row can be re-posted with a new
// address each time, so the per-address cap alone left one IP free to mail
// any number of readers.
const AUTHORIZE_EMAIL_RATE_LIMIT_MAX = 20;

// A client a reader registered from Thingy's account panel authorizes that
// reader only: its id is pasted into one person's app, and deleting it there
// must not cut anyone else off.
export function clientOwnerRefusal(client: OauthClient, subscriberHash: string) {
  if (!client.ownerHash || client.ownerHash === subscriberHash) return null;
  logEvent('info', 'oauth_authorize_rejected', { reason: 'client_owner_mismatch', client_id: client.clientId });
  return errorPage(
    403,
    'This app belongs to another account',
    "This app was set up in someone else's Thingy account. Set it up from your own Thingy profile, under MCP connections, and use the client ID you get there."
  );
}

async function handleAuthorizeGet(event: LibrarianHttpEvent) {
  // Each GET creates a pending row; cap churn per client identity.
  if (!(await checkRateLimit(`oauth#authorize:${clientIdentityHash(event)}`, AUTHORIZE_RATE_LIMIT_MAX))) {
    return errorPage(429, 'Slow down', 'Too many sign-in attempts. Please wait a bit and try again.');
  }
  const params = queryParams(event);
  const client = await loadValidatedClient(params.client_id, params.redirect_uri);
  if (!client) {
    logEvent('info', 'oauth_authorize_rejected', { reason: 'unknown_client_or_redirect' });
    return errorPage(
      400,
      'Sign-in request rejected',
      'This connection request came from an unknown app or an unregistered redirect address.'
    );
  }
  const redirectUri = String(params.redirect_uri || '');
  const state = validState(params.state);
  if (String(params.state ?? '').length > 512) {
    return authorizeErrorRedirect(redirectUri, 'invalid_request', '', 'state is too long');
  }
  if (String(params.response_type || '') !== 'code') {
    return authorizeErrorRedirect(redirectUri, 'unsupported_response_type', state);
  }
  const scope = normalizeScope(params.scope);
  if (!scope) {
    return authorizeErrorRedirect(redirectUri, 'invalid_scope', state);
  }
  const codeChallenge = validCodeChallenge(params.code_challenge);
  const codeChallengeMethod = String(params.code_challenge_method || 'S256');
  if (!codeChallenge || codeChallengeMethod !== 'S256') {
    return authorizeErrorRedirect(redirectUri, 'invalid_request', state, 'PKCE with S256 is required');
  }
  const pending = await createPendingAuthorization({
    clientId: client.clientId,
    redirectUri,
    scope,
    state,
    codeChallenge
  });
  logEvent('info', 'oauth_authorize_started', { client_id: client.clientId, scope });
  return emailStepPage(pending.id, client.clientName, '', rememberedEmailFromEvent(event));
}

async function handleEmailStep(
  event: LibrarianHttpEvent,
  pending: OauthPending,
  client: OauthClient,
  body: JsonRecord,
  start: number
) {
  const email = normalizeEmail(body.email);
  if (!EMAIL_RE.test(email)) {
    return emailStepPage(pending.id, client.clientName, 'Enter a valid email address.');
  }
  if (!(await checkRateLimit(`oauth#email:${clientIdentityHash(event)}`, AUTHORIZE_EMAIL_RATE_LIMIT_MAX))) {
    return emailStepPage(pending.id, client.clientName, 'Too many sign-in attempts. Please wait a bit and try again.');
  }
  const turnstile = await checkTurnstile({
    token: turnstileTokenFrom(body),
    event,
    emailHash: emailHash(email),
    surface: 'mcp_signin',
    site: 'mcp',
    source: 'mcp-authorize',
    report: turnstileClientReport(body)
  });
  if (!turnstile.allowed) {
    return emailStepPage(
      pending.id,
      client.clientName,
      // The same sentence as /auth's refusal (2026-11-28), but "Try again":
      // this page is a POST answer, so a reload re-sends the spent token (or,
      // as a GET, loses the pending request); the page below has a new widget.
      'We couldn’t confirm you’re not a bot. Try again, or email jamie@thingelstad.com.',
      email
    );
  }
  let subscriber;
  try {
    subscriber = await fetchSubscriber(email);
  } catch (error) {
    logEvent('error', 'oauth_authorize_buttondown_lookup_failed', errorFields(error, { email_hash: emailHash(email) }));
    return lookupFailedPage(
      emailStepPage(pending.id, client.clientName, 'Could not check that subscription right now. Try again.')
    );
  }
  const status = subscriberStatus(subscriber);
  if (status !== 'active' && status !== 'premium') {
    logEvent('info', 'oauth_authorize_subscriber_not_active', {
      email_hash: emailHash(email),
      subscriber_status: status
    });
    return emailStepPage(
      pending.id,
      client.clientName,
      'That email is not an active Weekly Thing subscription. Sign in at thingy.thingelstad.com/signin first - Thingy can add you to The Weekly Thing there.'
    );
  }
  const sent = await sendLoginCodeEmail({ email, subscriber, source: 'thingy', event, start });
  if (sent.status === 'rate_limited') {
    return emailStepPage(pending.id, client.clientName, 'Too many sign-in emails. Wait a bit and try again.');
  }
  await updatePending(pending.id, { email, status: 'awaiting_code' });
  return codeStepPage(pending.id, email);
}

async function handleCodeStep(event: LibrarianHttpEvent, pending: OauthPending, client: OauthClient, body: JsonRecord) {
  if (pending.status !== 'awaiting_code' || !pending.email) {
    return emailStepPage(pending.id, client.clientName, 'Start again with your email address.');
  }
  const code = validMagicCode(body.code);
  if (!code) {
    return codeStepPage(pending.id, pending.email, 'Enter the six-digit code from the email.');
  }
  const result = await verifyPendingCode(pending.email, code, event);
  if (result.status === 'rate_limited') {
    return codeStepPage(pending.id, pending.email, 'Too many attempts. Wait a bit and try again.');
  }
  if (result.status === 'code_invalid' || result.status === 'link_invalid') {
    return codeStepPage(pending.id, pending.email, 'That code is not right or has expired. Check the newest email.');
  }
  if (result.status === 'subscriber_unavailable') {
    return lookupFailedPage(
      codeStepPage(pending.id, pending.email, 'Could not confirm your subscription right now. Try again.')
    );
  }
  if (result.status === 'not_active') {
    return emailStepPage(pending.id, client.clientName, 'That subscription is not active.');
  }
  const entitlements = entitlementsForSubscriber({
    email: result.email,
    subscriber: result.subscriber,
    status: result.subscriberStatus
  });
  const refusal = clientOwnerRefusal(client, emailHash(result.email));
  if (refusal) {
    await deletePending(pending.id);
    return refusal;
  }
  await updatePending(pending.id, {
    subscriberHash: emailHash(result.email),
    entitlements: entitlements.map(String),
    status: 'verified'
  });
  const consent = consentPage(pending.id, client.clientName, pending.scope);
  consent.cookies = [emailCookie(result.email)];
  logEvent('info', 'oauth_authorize_verified', {
    client_id: client.clientId,
    subscriber_hash: emailHash(result.email)
  });
  return consent;
}

async function handleApproveStep(pending: OauthPending, client: OauthClient, body: JsonRecord) {
  if (pending.status !== 'verified' || !pending.subscriberHash) {
    return errorPage(400, 'Sign-in incomplete', 'Verify your email before approving access. Start over from the app.');
  }
  const refusal = clientOwnerRefusal(client, pending.subscriberHash);
  if (refusal) {
    await deletePending(pending.id);
    return refusal;
  }
  if (String(body.decision || '') !== 'approve') {
    await deletePending(pending.id);
    logEvent('info', 'oauth_authorize_denied', { client_id: client.clientId });
    return authorizeErrorRedirect(pending.redirectUri, 'access_denied', pending.state);
  }
  const code = await createAuthCode(pending);
  await deletePending(pending.id);
  logEvent('info', 'oauth_authorize_code_issued', {
    client_id: client.clientId,
    subscriber_hash: pending.subscriberHash,
    scope: pending.scope
  });
  return redirectWithParams(pending.redirectUri, { code, state: pending.state, iss: oauthIssuer() });
}

async function handleAuthorizePost(event: LibrarianHttpEvent, start: number) {
  const body = parseBody(event);
  const pending = await getPending(body.pending);
  if (!pending) {
    return errorPage(
      400,
      'Sign-in already finished or expired',
      'This sign-in was completed in another window, or it expired. Close this window and check the app - if it still shows an error there, start the connection again and finish every step in this same browser.'
    );
  }
  // Re-validate the client and the exact redirect_uri on every step: a client
  // deleted or re-registered mid-flow must not receive a code.
  const client = await loadValidatedClient(pending.clientId, pending.redirectUri);
  if (!client) {
    return errorPage(
      400,
      'Sign-in request rejected',
      'This connection request came from an unknown app or an unregistered redirect address.'
    );
  }
  const step = String(body.step || '');
  if (step === 'email') return handleEmailStep(event, pending, client, body, start);
  if (step === 'code') return handleCodeStep(event, pending, client, body);
  if (step === 'approve') return handleApproveStep(pending, client, body);
  return errorPage(400, 'Sign-in request rejected', 'Unsupported sign-in step.');
}

export async function handleAuthorize(event: LibrarianHttpEvent, start = performance.now()) {
  const { method } = methodAndPath(event);
  if (method === 'GET') return handleAuthorizeGet(event);
  return handleAuthorizePost(event, start);
}

// --- Token endpoint --------------------------------------------------------

async function handleAuthorizationCodeGrant(body: JsonRecord, clientId: string) {
  const code = String(body.code || '');
  const redirectUri = String(body.redirect_uri || '');
  const codeVerifier = validCodeVerifier(body.code_verifier);
  if (!code || !redirectUri || !clientId || !codeVerifier) {
    return tokenError('invalid_request', 'code, redirect_uri, client_id, and code_verifier are required');
  }
  const redeemed = await redeemAuthCode(code);
  if (!redeemed) {
    logEvent('info', 'oauth_token_code_rejected', { client_id: clientId });
    return tokenError('invalid_grant');
  }
  if (redeemed.clientId !== clientId || redeemed.redirectUri !== redirectUri) {
    logEvent('warning', 'oauth_token_code_binding_mismatch', { client_id: clientId });
    return tokenError('invalid_grant');
  }
  if (!verifyPkce(codeVerifier, redeemed.codeChallenge)) {
    logEvent('warning', 'oauth_token_pkce_failed', { client_id: clientId });
    return tokenError('invalid_grant');
  }
  const tokens = await mintTokens(
    {
      clientId,
      subscriberHash: redeemed.subscriberHash,
      entitlements: redeemed.entitlements,
      scope: redeemed.scope
    },
    { email: redeemed.email, verifiedAt: redeemed.verifiedAt }
  );
  // The reader's account panel lists this consent as a connection.
  await recordMcpConnection({
    subscriberHash: redeemed.subscriberHash,
    clientId,
    familyId: tokens.familyId,
    connectedAt: Math.floor(Date.now() / 1000),
    expiresAt: tokens.expiresAt
  });
  logEvent('info', 'oauth_token_issued', {
    client_id: clientId,
    subscriber_hash: redeemed.subscriberHash,
    grant_type: 'authorization_code'
  });
  return oauthJson(200, {
    access_token: tokens.accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: tokens.refreshToken,
    scope: tokens.scope
  });
}

async function handleRefreshTokenGrant(body: JsonRecord, clientId: string) {
  const refreshToken = String(body.refresh_token || '');
  if (!refreshToken || !clientId) {
    return tokenError('invalid_request', 'refresh_token and client_id are required');
  }
  const result = await redeemRefreshToken(refreshToken, clientId, checkConnectionMembership);
  if (result.status === 'reuse_revoked') {
    logEvent('warning', 'oauth_refresh_reuse_detected', { client_id: clientId });
    return tokenError('invalid_grant');
  }
  if (result.status === 'lapsed') {
    return tokenError('invalid_grant', 'The Weekly Thing subscription needs a fresh sign-in.');
  }
  if (result.status !== 'ok') {
    return tokenError('invalid_grant');
  }
  // Upsert: a grant made before connection rows existed appears here.
  await recordMcpConnection({
    subscriberHash: result.grant.subscriberHash,
    clientId,
    familyId: result.tokens.familyId,
    connectedAt: result.connectedAt,
    expiresAt: result.expiresAt
  });
  logEvent('info', 'oauth_token_issued', {
    client_id: clientId,
    subscriber_hash: result.grant.subscriberHash,
    grant_type: 'refresh_token'
  });
  return oauthJson(200, {
    access_token: result.tokens.accessToken,
    token_type: 'Bearer',
    expires_in: ACCESS_TOKEN_TTL_SECONDS,
    refresh_token: result.tokens.refreshToken,
    scope: result.tokens.scope
  });
}

export async function handleToken(event: LibrarianHttpEvent) {
  if (!(await checkRateLimit(`oauth#token:${clientIdentityHash(event)}`, TOKEN_RATE_LIMIT_MAX))) {
    logEvent('warning', 'oauth_token_rate_limited', {});
    return oauthJson(429, { error: 'invalid_request', error_description: 'Too many token requests.' });
  }
  const body = parseBody(event);
  const clientId = tokenRequestClientId(event, body);
  if (clientId === null) {
    logEvent('warning', 'oauth_token_client_auth_rejected', {});
    return invalidClient();
  }
  // The client must still exist (contract 4.15.0): a reader deleting an app
  // in Thingy ends its refreshes even if a connection row was never written.
  // getClient also renews the client's one-year ttl, so a client that only
  // ever refreshes does not lapse.
  if (clientId && !(await getClient(clientId))) {
    logEvent('info', 'oauth_token_unknown_client', { client_id: clientId });
    return invalidClient('Unknown client: register it again and reconnect.');
  }
  const grantType = String(body.grant_type || '');
  if (grantType === 'authorization_code') return handleAuthorizationCodeGrant(body, clientId);
  if (grantType === 'refresh_token') return handleRefreshTokenGrant(body, clientId);
  return tokenError('unsupported_grant_type');
}
