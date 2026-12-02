import crypto from 'node:crypto';
import { LIBRARIAN_CONTRACT_VERSION } from './librarian-contract.mjs';

export interface LibrarianHttpEvent {
  method?: string;
  requestId?: string;
  native?: boolean;
  headers?: Record<string, unknown> | null;
  // API Gateway HTTP API v2 and Lambda Function URLs deliver request cookies
  // here as "name=value" entries, never in the headers map.
  cookies?: string[];
  body?: string | null;
  isBase64Encoded?: boolean;
  queryStringParameters?: Record<string, string | undefined> | null;
  rawQueryString?: string;
  requestContext?: {
    requestId?: string;
    http?: { method?: string; sourceIp?: string };
    identity?: { sourceIp?: string };
  };
  httpMethod?: string;
  rawPath?: string;
  path?: string;
}

interface LibrarianRequestContext {
  awsRequestId?: string;
}

export interface LibrarianHttpResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  // API Gateway HTTP API v2 sets response cookies from this array.
  cookies?: string[];
}

export function allowedOrigins() {
  return String(process.env.ALLOWED_ORIGIN || 'https://weekly.thingelstad.com')
    .split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);
}

export function normalizeHeaders(headers: Record<string, unknown> = {}): Record<string, string> {
  return Object.fromEntries(
    Object.entries(headers || {}).map(([key, value]) => [key.toLowerCase(), String(value ?? '')])
  );
}

export function corsOrigin(event?: LibrarianHttpEvent | null) {
  const origins = allowedOrigins();
  const origin = String(normalizeHeaders(event?.headers || {}).origin || '');
  if (origin && origins.includes(origin)) return origin;
  return origins[0] || 'https://weekly.thingelstad.com';
}

export function jsonResponse(
  statusCode: number,
  payload: unknown,
  event?: LibrarianHttpEvent | null,
  headers: Record<string, string> = {}
): LibrarianHttpResponse {
  return {
    statusCode,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'x-librarian-contract-version': LIBRARIAN_CONTRACT_VERSION,
      'access-control-allow-origin': corsOrigin(event),
      'access-control-allow-headers': 'content-type, authorization, x-librarian-contract-version',
      'access-control-allow-methods': 'GET,OPTIONS,POST',
      'access-control-expose-headers': 'x-librarian-contract-version, x-request-id',
      ...headers
    },
    body: JSON.stringify(payload)
  };
}

export function parseBody(event?: LibrarianHttpEvent | null): Record<string, unknown> {
  const body = event?.body || '{}';
  const text = event?.isBase64Encoded ? Buffer.from(body, 'base64').toString('utf8') : body;
  const contentType = normalizeHeaders(event?.headers || {})['content-type'] || '';
  if (contentType.split(';')[0].trim() === 'application/x-www-form-urlencoded') {
    // OAuth token/authorize requests (RFC 6749) and plain HTML form posts.
    return Object.fromEntries(new URLSearchParams(text));
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

// HTML responses for the OAuth authorize pages. Deliberately no CORS headers:
// the authorization endpoint is a top-level browser navigation, not an API.
// Chrome enforces form-action against the REDIRECT CHAIN of a form
// submission. Include HTTPS callbacks plus the two loopback HTTP origins
// accepted by validRedirectUri; otherwise consent succeeds server-side but
// local MCP clients never receive the one-time code. The real control on
// redirect targets is the server-side exact redirect_uri validation against
// the registered client.
const PAGE_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src https://thingy.thingelstad.com; form-action 'self' https: http://localhost:* http://127.0.0.1:*; base-uri 'none'; frame-ancestors 'none'";
const TURNSTILE_ORIGIN = 'https://challenges.cloudflare.com';

export function htmlResponse(
  statusCode: number,
  html: string,
  headers: Record<string, string> = {},
  options: { turnstile?: boolean; scriptHashes?: string[] } = {}
): LibrarianHttpResponse {
  // A page's own inline script is allowed by its hash only (the /authorize
  // email step's Turnstile script, auth/authorize-turnstile.mts).
  const scriptSources = [...(options.scriptHashes || []), TURNSTILE_ORIGIN].join(' ');
  return {
    statusCode,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      // Only the page that sends a sign-in code loads Cloudflare Turnstile
      // (its script and its challenge iframe).
      'content-security-policy': options.turnstile
        ? `${PAGE_CSP}; script-src ${scriptSources}; frame-src ${TURNSTILE_ORIGIN}`
        : PAGE_CSP,
      'referrer-policy': 'no-referrer',
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'cache-control': 'no-store',
      ...headers
    },
    body: html
  };
}

export function methodAndPath(event?: LibrarianHttpEvent | null) {
  const method = (event?.method || event?.requestContext?.http?.method || event?.httpMethod || 'GET').toUpperCase();
  const path = (event?.rawPath || event?.path || '/').replace(/\/$/, '') || '/';
  return { method, path };
}

export function eventSummary(event?: LibrarianHttpEvent | null, context?: LibrarianRequestContext | null) {
  const { method, path } = methodAndPath(event);
  const headers = normalizeHeaders(event?.headers || {});
  return {
    request_id: context?.awsRequestId || event?.requestId || event?.requestContext?.requestId || '',
    method,
    path,
    origin: headers.origin,
    // Identify lingering uptime probes during HTTP-door retirement. Keep this
    // bounded and health-only; no reader request headers enter application logs.
    ...(method === 'GET' && path === '/health'
      ? {
          health_user_agent: String(headers['user-agent'] || '')
            .replace(/[\r\n]/g, ' ')
            .slice(0, 200)
        }
      : {})
  };
}

// The connection sourceIp behind CloudFront is the CloudFront-to-origin
// egress address, NOT the viewer - every per-IP rate limit and guest
// quota was keying on whichever POP connection carried the request
// (QA R2-04: one visitor's allowance read 2 -> 1 -> 2 across three
// questions). CloudFront appends the true viewer address as the LAST
// entry of X-Forwarded-For (anything earlier is client-supplied and
// untrusted), so prefer that; the bare connection address remains the
// fallback for direct invocations.
const IPV4_OR_6 = /^[0-9a-fA-F.:]+$/;

export function clientSourceIp(event?: LibrarianHttpEvent | null) {
  if (event?.native) {
    const address = String(normalizeHeaders(event.headers || {})['cloudfront-viewer-address'] || '');
    const ip = address.slice(0, address.lastIndexOf(':')).replace(/^\[|\]$/g, '');
    return IPV4_OR_6.test(ip) ? ip : '';
  }
  const forwarded = String(normalizeHeaders(event?.headers || {})['x-forwarded-for'] || '');
  if (forwarded) {
    const entries = forwarded.split(',').map((entry) => entry.trim());
    const last = entries[entries.length - 1] || '';
    if (IPV4_OR_6.test(last)) return last;
  }
  return event?.requestContext?.http?.sourceIp || event?.requestContext?.identity?.sourceIp || '';
}

// Abuse forensics without raw IPs in logs: the hashed viewer identity plus
// the forwarding topology (X-Forwarded-For hop count, and whether the
// request came through the edge). The 2026-09-02 fleet and the
// CloudFront-identity bug were both diagnosable only by code-reading; this
// makes them queryable. A native request has no connection address: it came
// through the edge exactly when CloudFront stamped a well-formed
// CloudFront-Viewer-Address (the native origins take signed CloudFront
// traffic only). Event-shaped requests compare the connection peer with the
// viewer address, as before.
export function forwardingShape(event?: LibrarianHttpEvent | null) {
  const headers = normalizeHeaders(event?.headers || {});
  const forwarded = String(headers['x-forwarded-for'] || '');
  const viewer = clientSourceIp(event);
  const connection = event?.requestContext?.http?.sourceIp || '';
  return {
    ip_hash: viewer ? crypto.createHash('sha256').update(viewer).digest('hex').slice(0, 16) : '',
    xff_depth: forwarded ? forwarded.split(',').length : 0,
    via_edge: event?.native ? Boolean(viewer) : Boolean(connection && viewer && connection !== viewer)
  };
}

export function userAgent(event?: LibrarianHttpEvent | null) {
  return normalizeHeaders(event?.headers || {})['user-agent'] || '';
}
