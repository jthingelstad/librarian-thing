// The MCP connector's email step (`/authorize`, oauth-routes.mts) and its half
// of Cloudflare Turnstile; the server's half is shared/turnstile.mts.
//
// The form always carries `turnstile_reason` as `no-script`: a post with no
// script running (a person without scripts, or a client posting the form as
// drawn) says so, and its button is drawn pressable. When the script runs it
// does what Cloudflare's own guide for a sign-in form does (2026-12-02, after
// Road Sign Math's form, roadsignmath.xyz src/quiz/turnstile.ts, which the
// owner tried and asked every Turnstile sign-in page to follow; until then
// this widget was hidden unless Cloudflare wanted a click and the button
// always posted, with or without a token):
//
// - **The widget is always shown** (`appearance: 'always'`, Cloudflare's
//   default and "the best option for most implementations"), managed, as wide
//   as the form (`size: 'flexible'`), so a person sees it working, asking or
//   failing instead of nothing.
// - **The button follows the widget, not a clock.** It is held (disabled, with
//   `CHECKING` under the widget, or `ASKING` while a checkbox shows) until the
//   widget gives a token, then it is free and a press posts at once. A token
//   that expires holds it again until the widget's own refresh.
// - **A check that can't run is said on the page, before any press**
//   (`.ts-note`): `BLOCKED` when Cloudflare's script didn't load
//   (`script-blocked`: a content blocker or the network), came without its API
//   (`script-empty`) or never arrived (`loading-timeout`); `UNSUPPORTED` when
//   Cloudflare says the browser can't run it; `STUCK` for the codes Cloudflare
//   never retries (`FINAL_CODES`) and a widget that gave nothing in
//   `GIVE_UP_MS` (`solving-timeout`, or the last `error:<code>`; never while a
//   checkbox is showing, which is the person's to answer). What the button
//   does then is the mode's, which the server draws on the slot: in `observe`,
//   where nobody is refused, it comes free, the sentence ends with `STILL` and
//   the form posts with the reason; in `enforce` (`data-hold`) it stays held,
//   since that post would only be refused. A token that comes later frees it
//   either way. In `off` the page draws no widget and no script.
//
// The post carries the token (`turnstile_token`), or why there is none
// (`turnstile_reason`, the words above, or `no-widget`), how long the widget
// held the button from the page being drawn (`turnstile_wait_ms`) and how long
// the page had been open at the press (`turnstile_page_ms`). The words are
// Road Sign Math's and Release Notes'. The server decides; nothing here is
// trusted, and these only reach the `turnstile_checked` log line.
//
// Cloudflare's first error is not the end. The widget retries on its own
// (`retry: 'auto'`, every `RETRY_INTERVAL_MS`), and Cloudflare documents most
// codes as retryable. So an error is only remembered, and the button stays
// held; a token that comes later frees it. The error callback returns false,
// as Cloudflare's retry example does to "let Turnstile handle the retry".
//
// The page's CSP allows this one inline script by its hash
// (`AUTHORIZE_TURNSTILE_JS_HASH`) and Cloudflare's origin, nothing else.

import { createHash } from 'node:crypto';

export const TURNSTILE_SCRIPT_URL = 'https://challenges.cloudflare.com/turnstile/v0/api.js';

/** How often the widget retries after an error (Cloudflare's default is 8 s). */
export const RETRY_INTERVAL_MS = 2000;

/**
 * How long a widget with no token, no final error and no checkbox showing
 * holds the button before the page says it didn't finish. Cloudflare:
 * "typically take only a few seconds".
 */
export const GIVE_UP_MS = 15_000;

/** Under the widget while it works, and while it asks. */
export const CHECKING = 'Checking your browser…';
export const ASKING = 'Check the box above to continue.';
/** Cloudflare's script didn't load, came empty or never arrived. */
export const BLOCKED =
  'Your browser didn’t load the check that confirms you’re not a bot. If you use a content or ad blocker, turn it off for this site and reload the page, or try another browser.';
/** Cloudflare's unsupported-callback. */
export const UNSUPPORTED = 'This browser can’t run the check that confirms you’re not a bot. Try another browser.';
/** A code Cloudflare never retries, or nothing in `GIVE_UP_MS`. */
export const STUCK =
  'The check that confirms you’re not a bot didn’t finish. Reload the page to try again, or try another browser.';
/** Added in observe, where the button comes free anyway. */
export const STILL = ' You can still sign in.';

/**
 * The error codes Cloudflare documents as not retried (Turnstile's client-side
 * error codes): the widget can't recover from them, so they end the wait.
 */
export const FINAL_CODES = ['110100', '110110', '110200', '200100', '400020', '400021', '400070'];

/** The function Cloudflare's script calls once it has loaded (`onload=`). */
const ONLOAD = 'librarianTurnstileLoaded';

/**
 * The page's script for a form drawn with a Turnstile slot (`form[data-turnstile]`
 * holding `.ts-slot` with `data-sitekey`, `data-action` and, in enforce,
 * `data-hold`; `.ts-note` for its words; one submit button).
 */
export const AUTHORIZE_TURNSTILE_JS = `(() => {
  const form = document.querySelector('form[data-turnstile]');
  const slot = form && form.querySelector('.ts-slot');
  if (!slot) return;
  const field = (name) => form.querySelector('input[name="' + name + '"]');
  const tokenField = field('turnstile_token'), reasonField = field('turnstile_reason'), waitField = field('turnstile_wait_ms');
  const pageField = field('turnstile_page_ms'), drawn = Date.now();
  const button = form.querySelector('button[type="submit"]'), note = form.querySelector('.ts-note');
  // enforce: a form with no token is refused, so its button stays held.
  const hold = slot.dataset.hold !== undefined;
  const words = ${JSON.stringify({ CHECKING, ASKING, BLOCKED, UNSUPPORTED, STUCK, STILL })};
  const blocked = ['script-blocked', 'script-empty', 'loading-timeout'];
  const finalCodes = ${JSON.stringify(FINAL_CODES)};
  reasonField.value = 'no-widget';
  // final: why there is no token, said on the page. lastError: Cloudflare's newest error, while its
  // own retry may still bring a token. freed: when the button first came free, from the page drawn.
  let token = '', final = '', lastError = '', interactive = false, loaded = false, freed = -1;
  let widget, sending = false, timer = 0;
  const say = (kind, text) => {
    if (!note) return;
    note.dataset.kind = kind;
    note.textContent = text;
    note.hidden = !text;
  };
  // The button follows the widget: free with a token; with a reason, free only in observe.
  const show = () => {
    const free = !!token || (!!final && !hold);
    if (free && freed < 0) freed = Date.now() - drawn;
    if (button) button.disabled = !free;
    slot.dataset.turnstile = blocked.indexOf(final) !== -1 ? 'none' : 'on';
    if (token) return say('', '');
    if (!final) return say('wait', interactive ? words.ASKING : words.CHECKING);
    const why = final === 'unsupported' ? words.UNSUPPORTED : blocked.indexOf(final) !== -1 ? words.BLOCKED : words.STUCK;
    say(hold ? 'stop' : 'wait', hold ? why : why + words.STILL);
  };
  const stop = (reason) => { token = ''; final = reason; show(); };
  // Nothing in GIVE_UP_MS: said, unless a checkbox is showing (then it is asked again later).
  const giveUp = () => {
    timer = 0;
    if (token || final) return;
    if (interactive) return arm();
    stop(lastError || (loaded ? 'solving-timeout' : 'loading-timeout'));
  };
  const disarm = () => { if (timer) clearTimeout(timer); timer = 0; };
  const arm = () => { disarm(); timer = setTimeout(giveUp, ${GIVE_UP_MS}); };
  show();
  arm();
  window.${ONLOAD} = () => {
    loaded = true;
    const api = window.turnstile;
    if (!api || typeof api.render !== 'function') return stop('script-empty');
    try {
      widget = api.render(slot, {
        sitekey: slot.dataset.sitekey,
        action: slot.dataset.action,
        appearance: 'always',
        size: 'flexible',
        'refresh-expired': 'auto',
        retry: 'auto',
        'retry-interval': ${RETRY_INTERVAL_MS},
        'response-field': false,
        callback: (t) => { token = t; final = ''; lastError = ''; interactive = false; disarm(); show(); },
        'expired-callback': () => { token = ''; show(); arm(); },
        // A checkbox that shows after the clock gave up means the check can go on: the hint
        // follows the widget, and the clock runs again for whatever comes after the checkbox.
        'before-interactive-callback': () => { interactive = true; final = ''; show(); arm(); },
        'after-interactive-callback': () => { interactive = false; show(); if (!token && !final) arm(); },
        'unsupported-callback': () => stop('unsupported'),
        'error-callback': (code) => {
          token = '';
          const clean = String(code || '').replace(/[^a-z0-9]/gi, '').slice(0, 12) || 'unknown';
          lastError = 'error:' + clean;
          interactive = false;
          if (finalCodes.indexOf(clean) !== -1) final = lastError;
          show();
          // The clock stopped when the token came, so a retry that stalls gets a wait of its own.
          // A clock that is running is left alone: errors that keep coming every retry interval
          // must not push the end away for ever.
          if (!final && !timer) arm();
          return false;
        }
      });
    } catch (e) { stop('script-empty'); }
  };
  const script = document.createElement('script');
  script.src = '${TURNSTILE_SCRIPT_URL}?render=explicit&onload=${ONLOAD}';
  script.async = true;
  script.onerror = () => stop('script-blocked');
  document.head.appendChild(script);
  // Back to this page from the browser's cache, the form is pressable again, but its token is
  // spent: the widget is asked for a new one, and the button is held until it comes.
  if (window.addEventListener) window.addEventListener('pageshow', (e) => {
    if (!e.persisted) return;
    sending = false;
    if (token) {
      token = '';
      try { window.turnstile.reset(widget); } catch (err) {}
      arm();
    }
    show();
  });
  form.addEventListener('submit', (event) => {
    // The form goes by form.submit() below (which fires no submit event), so the browser's own
    // post is always stopped: one press, one post, and none while the button is held.
    event.preventDefault();
    if (sending || !(token || (final && !hold))) return;
    sending = true;
    tokenField.value = token;
    waitField.value = String(freed < 0 ? 0 : freed);
    if (pageField) pageField.value = String(Date.now() - drawn);
    reasonField.value = token ? '' : final;
    form.submit();
  });
})();`;

/** The CSP source that allows exactly this script inline. */
export const AUTHORIZE_TURNSTILE_JS_HASH = `'sha256-${createHash('sha256').update(AUTHORIZE_TURNSTILE_JS, 'utf8').digest('base64')}'`;

/**
 * The slot keeps the widget's height while the script works (none without
 * scripts, or once Cloudflare's script is known not to have come), the held
 * button's look, and the words under the widget: quiet while it works, an
 * error's look when the button is held for good.
 */
export const AUTHORIZE_TURNSTILE_STYLE = `.ts-slot { margin-bottom: 0.75rem; }
.ts-slot[data-turnstile="on"] { min-height: 65px; }
button[disabled] { background: var(--border); color: var(--text-muted); cursor: default; }
.ts-note { margin: 0 0 1rem; font-size: 0.85rem; color: var(--text-muted); }
.ts-note[data-kind="stop"] { padding: 0.6rem 0.7rem; border: 1px solid #b3402a; border-radius: 8px; color: #b3402a; font-weight: 600; }`;

function escapeAttribute(value: string) {
  return value.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

/**
 * The widget's place in the form: the fields the script fills, the slot it
 * draws into (with `data-hold` when a missing token would be refused), and
 * the words under it (empty and hidden until the script speaks).
 */
export function turnstileSlotHtml(siteKey: string, action: string, hold: boolean) {
  return `<input type="hidden" name="turnstile_token" value="">
<input type="hidden" name="turnstile_reason" value="no-script">
<input type="hidden" name="turnstile_wait_ms" value="">
<input type="hidden" name="turnstile_page_ms" value="">
<div class="ts-slot" data-sitekey="${escapeAttribute(siteKey)}" data-action="${escapeAttribute(action)}"${hold ? ' data-hold' : ''}></div>
<p class="ts-note" role="status" hidden></p>`;
}

/** The inline script element, exactly as hashed. */
export function turnstileScriptHtml() {
  return `<script>${AUTHORIZE_TURNSTILE_JS}</script>`;
}
