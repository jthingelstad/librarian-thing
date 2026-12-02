/**
 * Cloudflare Turnstile: is a person asking us to send this email?
 *
 * Every public `/auth` action that sends mail to a typed address (subscribe,
 * resend_confirmation, the sign-in `check`, and the MCP connector's email
 * step) carries a Turnstile token from the page. We ask Cloudflare whether
 * it is good before anything is written or sent.
 *
 * Subscription bombing is why (Jamie, 2026-10-14): bots type a victim's real
 * address into hundreds of forms so the victim's inbox fills with
 * confirmation mail. Double opt-in keeps them off the list, but we still
 * send the mail. Buttondown's firewall blocked real readers when it was
 * strict, so it now accepts-as-blocked and Jamie reviews; Turnstile is what
 * tells him which of those were people.
 *
 * Modes (`TURNSTILE_MODE`, default `observe`):
 * - `observe` checks and records every token and never refuses anyone.
 * - `enforce` refuses a missing or failed token. A Cloudflare outage or a
 *   missing secret still lets the request through: Buttondown's firewall
 *   and double opt-in are behind us, and a reader is never locked out by
 *   our own plumbing.
 * - `off` skips the check.
 *
 * The mode is per site (Jamie, 2026-10-20: enforce on the Weekly Thing
 * website first). `TURNSTILE_MODE_WEEKLY`, `TURNSTILE_MODE_THINGY` and
 * `TURNSTILE_MODE_MCP` each override `TURNSTILE_MODE` for the forms on
 * weekly.thingelstad.com (any `/auth` source but `thingy`), the Thingy
 * sign-in page, and the MCP connector's email step.
 *
 * Release Notes' server (`source: release-notes`, 2026-10-25) is its own
 * site, `release-notes`, and it is permanently observe: a server has no
 * widget, so it never carries a token and must never be refused for that
 * (2026-11-28). It used to be counted as Thingy, which filled Thingy's
 * numbers with "missing" and would have refused it the day Thingy enforced.
 * Nothing proves a caller is that server: anyone can say the word. Today it
 * buys nothing a caller did not already get by saying `thingy`, which
 * observes too; see `turnstileSiteForSource`.
 *
 * A pass counts only when Cloudflare saw the widget on one of our pages with
 * the action that page draws (`EXPECTED_WIDGETS`), as Cloudflare's docs ask.
 * Anything else is a `fail` coded `hostname-mismatch` or `action-mismatch`.
 *
 * One token serves one address for five minutes. The subscribe form checks
 * and then subscribes, and the sign-in page offers subscribe/resend after a
 * check; a Turnstile token is single-use at Cloudflare, so the verdict is
 * remembered (keyed by the token's hash, bound to the email's hash) and the
 * follow-up call reuses it. A token presented for a different address fails.
 */

import { GetItemCommand, PutItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import { dynamodb } from './aws-clients.mjs';
import { allowedOrigins, clientSourceIp, normalizeHeaders } from './http.mjs';
import type { LibrarianHttpEvent } from './http.mjs';
import { logEvent } from './logging.mjs';
import { oauthIssuer } from './oauth-store.mjs';
import { stableHash } from './session.mjs';

/** Public: it is in every page that renders the widget. */
export const TURNSTILE_SITE_KEY = '0x4AAAAAAFWqGqZVkNAWfIQn';
export const SITEVERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
/** The mode for a site with no override of its own. */
export const DEFAULT_TURNSTILE_MODE: TurnstileMode = 'observe';
/** The weekly site enforces unless the stack says otherwise (2026-10-20). */
export const DEFAULT_SITE_MODES: Readonly<Record<TurnstileSite, TurnstileMode | undefined>> = {
  weekly: 'enforce',
  thingy: undefined,
  mcp: undefined
};
/** The sites whose mode can be set: the three a person reaches through a widget. */
export const TURNSTILE_SITES: readonly TurnstileSite[] = ['weekly', 'thingy', 'mcp'];
/**
 * Sites that never refuse, whatever any setting says: callers with no widget.
 * They are checked, logged and counted under their own name all the same.
 */
export const TURNSTILE_EXEMPT_SITES: readonly TurnstileCheckSite[] = ['release-notes'];
/** Every site a check is logged and counted under. */
export const TURNSTILE_CHECK_SITES: readonly TurnstileCheckSite[] = [...TURNSTILE_SITES, ...TURNSTILE_EXEMPT_SITES];

/**
 * Where a passing token may have been made: each page that draws this widget
 * and the action it gives it. Built from every page's code and from 30 days
 * of passes in the logs (2026-10-29 to 2026-11-28, the log group's whole
 * retention), which saw exactly these five pairs:
 * - weekly.thingelstad.com `subscribe`: the subscribe form
 *   (weekly.thingelstad.com apps/site/_includes/partials/subscribe-form.njk)
 * - weekly.thingelstad.com `members`: the Supporting Member upgrade form
 *   (partials/upgrade-form.njk)
 * - www.thingelstad.com `subscribe`: the blog's Weekly Thing card
 *   (thing-hugo static/assets/js/subscribe.js)
 * - thingy.thingelstad.com `thingy-signin`: Thingy's sign-in page
 *   (thingy.thingelstad.com web/src/react/SignInApp.tsx)
 * - librarian.thingelstad.com `mcp-signin`: the MCP connector's email step
 *   (auth/oauth-routes.mts)
 * A page that adds a widget or renames its action must be added here first,
 * or the weekly site refuses its readers.
 */
export const EXPECTED_WIDGETS: Readonly<Record<string, readonly string[]>> = {
  'weekly.thingelstad.com': ['subscribe', 'members'],
  'www.thingelstad.com': ['subscribe'],
  'thingy.thingelstad.com': ['thingy-signin'],
  'librarian.thingelstad.com': ['mcp-signin']
};

const TOKEN_VALID_SECONDS = 300;
const MAX_TOKEN_USES = 3;
const VERIFY_TIMEOUT_MS = 4000;
const STATS_PK = 'turnstile#stats';
const STATS_TTL_DAYS = 45;

export type TurnstileMode = 'off' | 'observe' | 'enforce';
/**
 * Where the request came from, which decides the mode: the Weekly Thing
 * website's forms, the Thingy sign-in page, or the MCP connector's email
 * step. A `/auth` call is `thingy` only when its `source` says so.
 */
export type TurnstileSite = 'weekly' | 'thingy' | 'mcp';
/** A site with a mode of its own, or one that is exempt (`TURNSTILE_EXEMPT_SITES`). */
export type TurnstileCheckSite = TurnstileSite | 'release-notes';
/** check: the address check that signs a reader in (or tells the form to subscribe). */
export type TurnstileSurface = 'subscribe' | 'resend' | 'check' | 'mcp_signin';
/**
 * pass / fail: Cloudflare's answer. missing: the page sent no token.
 * error: Cloudflare could not be asked. unconfigured: no secret key.
 */
export type TurnstileResult = 'pass' | 'fail' | 'missing' | 'error' | 'unconfigured' | 'off';

export interface TurnstileVerdict {
  result: TurnstileResult;
  mode: TurnstileMode;
  /** Absent only when the caller named no site (tests); every route names one. */
  site?: TurnstileCheckSite;
  /** True when this request may go ahead. Always true outside enforce mode. */
  allowed: boolean;
  codes: string[];
  /** The verdict came from an earlier call with the same token. */
  reused: boolean;
}

type Db = Pick<typeof dynamodb, 'send'>;
interface Deps {
  db?: Db;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

function parseMode(raw: unknown): TurnstileMode | undefined {
  const value = String(raw || '')
    .trim()
    .toLowerCase();
  return value === 'off' || value === 'observe' || value === 'enforce' ? value : undefined;
}

/**
 * The mode for one site: its own `TURNSTILE_MODE_<SITE>`, else
 * `TURNSTILE_MODE`, else the site's default. Without a site, the global
 * setting alone.
 */
export function turnstileMode(site?: TurnstileCheckSite): TurnstileMode {
  const global = parseMode(process.env.TURNSTILE_MODE);
  if (!site) return global || DEFAULT_TURNSTILE_MODE;
  // An exempt site observes, whatever the settings say.
  if (site === 'release-notes') return 'observe';
  return (
    parseMode(process.env[`TURNSTILE_MODE_${site.toUpperCase()}`]) ||
    global ||
    DEFAULT_SITE_MODES[site] ||
    DEFAULT_TURNSTILE_MODE
  );
}

/** Every site's mode, for the digest's note. */
export function turnstileModes(): Record<TurnstileSite, TurnstileMode> {
  return { weekly: turnstileMode('weekly'), thingy: turnstileMode('thingy'), mcp: turnstileMode('mcp') };
}

/**
 * The site behind a `/auth` call: Thingy and Release Notes say so in
 * `source`; the rest is the weekly website. Release Notes
 * (notes.yourversionnumber.com, 2026-10-25) asks from its server for an
 * address it has already proved with an emailed code, so there is no widget
 * and no token (Jamie: "Can't you do this the same way Thingy does?"). It was
 * counted as Thingy until 2026-11-28 and is its own exempt site now.
 *
 * `source` is whatever the caller sent, so a script can claim either name
 * and skip the weekly site's enforcement, as it could before this split.
 * Closing that needs Release Notes' server to prove who it is.
 */
export function turnstileSiteForSource(source: string): TurnstileCheckSite {
  if (source === 'thingy') return 'thingy';
  if (source === 'release-notes') return 'release-notes';
  return 'weekly';
}

/**
 * A coarse word for the caller, from headers a request sends anyway, so a
 * refused check can be told apart without keeping anything that identifies
 * anyone: never the raw user agent, the address or the IP.
 * - `client`: `browser` (a desktop or phone browser's user agent),
 *   `headless` (a browser driven by a script), `script` (an HTTP library or
 *   a command-line tool, our own servers included), `bot` (a crawler that
 *   says so), `empty` (no user agent) or `other`.
 * - `origin`: `listed` (one of the stack's `AllowedOrigin` pages or the
 *   Librarian itself), `other` (a page we do not know) or `none` (no Origin
 *   header, which a browser always sends on these posts).
 */
export function turnstileClient(event: LibrarianHttpEvent | null | undefined) {
  const headers = normalizeHeaders(event?.headers || {});
  const ua = String(headers['user-agent'] || '').trim();
  let client: 'browser' | 'headless' | 'script' | 'bot' | 'empty' | 'other';
  if (!ua) client = 'empty';
  else if (/headless|phantomjs|puppeteer|playwright|selenium|webdriver|lighthouse/i.test(ua)) client = 'headless';
  else if (/bot\b|crawl|spider|slurp|preview/i.test(ua)) client = 'bot';
  else if (
    /^(curl|wget|python|aiohttp|httpx|go-http-client|node|undici|axios|got|okhttp|java|apache-httpclient|libwww|lwp|ruby|php|guzzle|postman|insomnia|deno|bun|rust|reqwest|dart|powershell)\b/i.test(
      ua
    )
  )
    client = 'script';
  else if (/^Mozilla\/5\.0 /.test(ua) && /(AppleWebKit|Gecko|Firefox|Chrome|Safari)\//.test(ua)) client = 'browser';
  else client = 'other';
  const raw = String(headers.origin || '').trim();
  const listed = [...allowedOrigins(), oauthIssuer()];
  const origin: 'listed' | 'other' | 'none' = !raw ? 'none' : listed.includes(raw) ? 'listed' : 'other';
  return { client, origin };
}

/** Whether a passing token was made by one of our pages, and if not, why. */
export function turnstileWidgetMismatch(
  hostname: unknown,
  action: unknown
): '' | 'hostname-mismatch' | 'action-mismatch' {
  const host = String(hostname ?? '').toLowerCase();
  const actions = Object.hasOwn(EXPECTED_WIDGETS, host) ? EXPECTED_WIDGETS[host] : undefined;
  if (!actions) return 'hostname-mismatch';
  return actions.includes(String(action ?? '')) ? '' : 'action-mismatch';
}

export function turnstileSiteKey() {
  return String(process.env.TURNSTILE_SITE_KEY || '').trim() || TURNSTILE_SITE_KEY;
}

/** Enforce refuses only a token that is absent or that Cloudflare rejected. */
export function turnstileAllows(mode: TurnstileMode, result: TurnstileResult) {
  if (mode !== 'enforce') return true;
  return result !== 'fail' && result !== 'missing';
}

/** The token from a JSON body (`turnstile_token`) or a widget-posted form (`cf-turnstile-response`). */
export function turnstileTokenFrom(body: Record<string, unknown> | null | undefined) {
  const raw = body?.turnstile_token ?? body?.['cf-turnstile-response'] ?? '';
  // Cloudflare documents a 2048-character maximum.
  return String(raw || '')
    .trim()
    .slice(0, 2048);
}

/** What a server-drawn page said about its widget, for the log only (never trusted). */
export interface TurnstileClientReport {
  client_reason?: string;
  client_wait_ms?: number;
  client_page_ms?: number;
}

/**
 * The page's own words from a form drawn with the widget (the MCP connector's
 * email step, auth/authorize-turnstile.mts): `turnstile_reason` (why there is
 * no token: `no-script`, `no-widget`, `script-blocked`, `solving-timeout`,
 * `error:<code>` and the rest; anything not shaped like one is `other`),
 * `turnstile_wait_ms` and `turnstile_page_ms`. Since 2026-12-02 the wait is
 * how long the widget held the button from the page being drawn (the time
 * the widget took), and the page time is how long the page had been open at
 * the press. Kept small: a reason of at most 40 safe characters, times as
 * whole milliseconds up to ten minutes. They go to the log line and nowhere
 * else, and never change a verdict.
 */
export function turnstileClientReport(body: Record<string, unknown> | null | undefined): TurnstileClientReport {
  const text = (key: string) => String(body?.[key] ?? '').trim();
  const ms = (key: string) => {
    const value = text(key);
    return /^[0-9]{1,9}$/.test(value) ? Math.min(Number(value), 600_000) : undefined;
  };
  const reason = text('turnstile_reason');
  const wait = ms('turnstile_wait_ms');
  const page = ms('turnstile_page_ms');
  return {
    ...(reason ? { client_reason: /^[a-z0-9:-]{1,40}$/.test(reason) ? reason : 'other' } : {}),
    ...(wait !== undefined ? { client_wait_ms: wait } : {}),
    ...(page !== undefined ? { client_page_ms: page } : {})
  };
}

/** The day a check counts toward, in Central time (the digest's day). */
export function statsDay(at = Date.now()) {
  return new Date(at).toLocaleDateString('en-CA', { timeZone: 'America/Chicago' });
}

function tableName() {
  return process.env.TABLE_NAME || '';
}

const S = (value: unknown): AttributeValue => ({ S: String(value ?? '') });
const N = (value: number): AttributeValue => ({ N: String(value) });

function cacheKey(token: string) {
  return { pk: S(`turnstile#${stableHash(token)}`), sk: S('verdict') };
}

async function readCached(db: Db, token: string, nowMs: number) {
  const table = tableName();
  if (!table) return null;
  try {
    const response = await db.send(new GetItemCommand({ TableName: table, Key: cacheKey(token) }));
    const item = response.Item;
    if (!item) return null;
    const verifiedAt = Number(item.verified_at?.N || '0');
    if (nowMs / 1000 - verifiedAt > TOKEN_VALID_SECONDS) return null;
    return {
      result: (item.result?.S || 'fail') as 'pass' | 'fail',
      emailHash: item.email_hash?.S || '',
      uses: Number(item.uses?.N || '0'),
      codes: (item.codes?.S || '').split(',').filter(Boolean)
    };
  } catch (error) {
    logEvent('warning', 'turnstile_cache_read_failed', { error_type: (error as Error)?.name || 'Error' });
    return null;
  }
}

async function writeCached(
  db: Db,
  token: string,
  nowMs: number,
  verdict: { result: 'pass' | 'fail'; emailHash: string; codes: string[] }
) {
  const table = tableName();
  if (!table) return;
  const seconds = Math.floor(nowMs / 1000);
  try {
    await db.send(
      new PutItemCommand({
        TableName: table,
        Item: {
          ...cacheKey(token),
          result: S(verdict.result),
          email_hash: S(verdict.emailHash),
          codes: S(verdict.codes.join(',')),
          uses: N(1),
          verified_at: N(seconds),
          ttl: N(seconds + TOKEN_VALID_SECONDS * 2)
        }
      })
    );
  } catch (error) {
    logEvent('warning', 'turnstile_cache_write_failed', { error_type: (error as Error)?.name || 'Error' });
  }
}

async function bumpUses(db: Db, token: string) {
  const table = tableName();
  if (!table) return;
  try {
    await db.send(
      new UpdateItemCommand({
        TableName: table,
        Key: cacheKey(token),
        UpdateExpression: 'ADD #u :one',
        ExpressionAttributeNames: { '#u': 'uses' },
        ExpressionAttributeValues: { ':one': N(1) }
      })
    );
  } catch (error) {
    logEvent('warning', 'turnstile_cache_update_failed', { error_type: (error as Error)?.name || 'Error' });
  }
}

/**
 * The tally's field for one check: `<site>_<surface>_<result>`, for example
 * `weekly_subscribe_pass` or `release-notes_check_missing` (since 2026-11-28;
 * before that `<surface>_<result>` for every site together, which the reader
 * still accepts). A check with no site is counted as `unknown`.
 */
export function statsField(site: TurnstileCheckSite | undefined, surface: TurnstileSurface, result: TurnstileResult) {
  return `${site || 'unknown'}_${surface}_${result}`;
}

/** Count the check toward today's tally for the digest. Never throws. */
async function bumpStats(
  db: Db,
  site: TurnstileCheckSite | undefined,
  surface: TurnstileSurface,
  result: TurnstileResult,
  nowMs: number
) {
  const table = tableName();
  if (!table) return;
  try {
    await db.send(
      new UpdateItemCommand({
        TableName: table,
        Key: { pk: S(STATS_PK), sk: S(statsDay(nowMs)) },
        UpdateExpression: 'ADD #k :one SET #ttl = :ttl',
        ExpressionAttributeNames: { '#k': statsField(site, surface, result), '#ttl': 'ttl' },
        ExpressionAttributeValues: {
          ':one': N(1),
          ':ttl': N(Math.floor(nowMs / 1000) + STATS_TTL_DAYS * 86_400)
        }
      })
    );
  } catch (error) {
    logEvent('warning', 'turnstile_stats_failed', { error_type: (error as Error)?.name || 'Error' });
  }
}

/** Counts by surface, then result: `{ subscribe: { pass: 3, fail: 1 }, ... }`. */
export type TurnstileSurfaceStats = Partial<Record<TurnstileSurface, Partial<Record<TurnstileResult, number>>>>;
/**
 * A day's counts by site. `unknown` holds a check that named no site, and the
 * days before 2026-11-28, whose fields named none.
 */
export type TurnstileStats = Partial<Record<TurnstileCheckSite | 'unknown', TurnstileSurfaceStats>>;

const STATS_FIELD = /^(?:(weekly|thingy|mcp|release-notes|unknown)_)?(subscribe|resend|check|mcp_signin)_([a-z]+)$/;

/** One day's tally: `{ weekly: { subscribe: { pass: 3, fail: 1 } }, ... }`. */
export async function readTurnstileStats(day: string, db: Db = dynamodb) {
  const table = tableName();
  const out: TurnstileStats = {};
  if (!table) return out;
  const response = await db.send(new GetItemCommand({ TableName: table, Key: { pk: S(STATS_PK), sk: S(day) } }));
  for (const [name, value] of Object.entries(response.Item || {})) {
    const match = STATS_FIELD.exec(name);
    if (!match || !value.N) continue;
    const site = (match[1] || 'unknown') as TurnstileCheckSite | 'unknown';
    const surface = match[2] as TurnstileSurface;
    const result = match[3] as TurnstileResult;
    const counts = ((out[site] ||= {})[surface] ||= {});
    counts[result] = (counts[result] || 0) + Number(value.N);
  }
  return out;
}

async function siteverify(
  fetchImpl: typeof fetch,
  secret: string,
  token: string,
  ip: string
): Promise<{ result: 'pass' | 'fail' | 'error'; codes: string[]; action?: string; hostname?: string }> {
  const form = new URLSearchParams({ secret, response: token });
  if (ip) form.set('remoteip', ip);
  try {
    const response = await fetchImpl(SITEVERIFY_URL, {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: form,
      signal: AbortSignal.timeout(VERIFY_TIMEOUT_MS)
    });
    if (!response.ok) return { result: 'error', codes: [`http_${response.status}`] };
    const data = (await response.json()) as {
      success?: boolean;
      'error-codes'?: unknown;
      action?: string;
      hostname?: string;
    };
    const codes = Array.isArray(data['error-codes']) ? data['error-codes'].map(String).slice(0, 5) : [];
    // A bad secret is our fault, not the visitor's, and `internal-error` is
    // Cloudflare's own failure (its docs: the request can be retried). Both
    // go ahead in every mode (Jamie: "I'll accept risk when Cloudflare is down").
    if (!data.success && codes.some((code) => code.includes('secret') || code === 'internal-error')) {
      return { result: 'error', codes };
    }
    const action = typeof data.action === 'string' ? data.action.slice(0, 64) : undefined;
    const hostname = typeof data.hostname === 'string' ? data.hostname.slice(0, 253) : undefined;
    if (!data.success) return { result: 'fail', codes, action, hostname };
    // Cloudflare's docs: check that the token was made where and for what we
    // expect, or a token solved on someone else's page would pass here.
    const mismatch = turnstileWidgetMismatch(hostname, action);
    if (mismatch) return { result: 'fail', codes: [mismatch], action, hostname };
    return { result: 'pass', codes, action, hostname };
  } catch (error) {
    return { result: 'error', codes: [(error as Error)?.name || 'Error'] };
  }
}

/**
 * Check the token for one email-sending request. Never throws; the verdict
 * says whether to go ahead (`allowed`) and what to record (`result`).
 */
export async function checkTurnstile(
  input: {
    token: string;
    event: LibrarianHttpEvent;
    emailHash: string;
    surface: TurnstileSurface;
    site?: TurnstileCheckSite;
    /** What the caller said it was, for the log: a listed `source`, `none` or `unlisted` (never free text). */
    source?: string;
    /** The page's own words (`turnstileClientReport`), logged as they are; never part of the verdict. */
    report?: TurnstileClientReport;
  },
  deps: Deps = {}
): Promise<TurnstileVerdict> {
  const db = deps.db || dynamodb;
  const fetchImpl = deps.fetchImpl || fetch;
  const nowMs = (deps.now || Date.now)();
  const site = input.site;
  const mode = turnstileMode(site);
  const done = async (result: TurnstileResult, codes: string[] = [], reused = false, extra = {}) => {
    const verdict = {
      result,
      mode,
      site,
      allowed: turnstileAllows(mode, result),
      codes,
      reused
    };
    if (mode !== 'off') await bumpStats(db, site, input.surface, result, nowMs);
    logEvent(result === 'error' || result === 'unconfigured' ? 'warning' : 'info', 'turnstile_checked', {
      surface: input.surface,
      site,
      source: input.source || '',
      ...turnstileClient(input.event),
      result,
      mode,
      allowed: verdict.allowed,
      reused,
      codes,
      email_hash: input.emailHash,
      ...(input.report || {}),
      ...extra
    });
    return verdict;
  };

  if (mode === 'off') return { result: 'off', mode, site, allowed: true, codes: [], reused: false };
  const token = String(input.token || '');
  if (!token) return done('missing');
  const secret = String(process.env.TURNSTILE_SECRET_KEY || '').trim();
  if (!secret) return done('unconfigured');

  const cached = await readCached(db, token, nowMs);
  if (cached) {
    if (cached.emailHash && input.emailHash && cached.emailHash !== input.emailHash) {
      return done('fail', ['token-other-address'], true);
    }
    if (cached.uses >= MAX_TOKEN_USES) return done('fail', ['token-used-up'], true);
    await bumpUses(db, token);
    return done(cached.result, cached.codes, true);
  }

  const answer = await siteverify(fetchImpl, secret, token, clientSourceIp(input.event));
  if (answer.result !== 'error') {
    await writeCached(db, token, nowMs, { result: answer.result, emailHash: input.emailHash, codes: answer.codes });
  }
  return done(answer.result, answer.codes, false, { action: answer.action, hostname: answer.hostname });
}
