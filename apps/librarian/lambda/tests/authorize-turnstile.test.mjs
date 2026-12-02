/**
 * The MCP email step's Turnstile script (auth/authorize-turnstile.mts,
 * 2026-12-02), run here as a browser would, on a made-up page whose clock,
 * Cloudflare script and widget the test moves. The same behaviour as Road
 * Sign Math's sign-in form: the widget always shown, the button held until a
 * token, a check that can't run said before any press, observe frees and
 * enforce holds, one press one post.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import {
  ASKING,
  AUTHORIZE_TURNSTILE_JS,
  BLOCKED,
  CHECKING,
  FINAL_CODES,
  GIVE_UP_MS,
  RETRY_INTERVAL_MS,
  STILL,
  STUCK,
  UNSUPPORTED,
  turnstileScriptHtml,
  turnstileSlotHtml
} from '../dist/auth/authorize-turnstile.mjs';

/** The email step's script on a made-up page. */
function pageScript({ hold = false } = {}) {
  let now = 0;
  let nextId = 1;
  let timers = [];
  const fields = {
    turnstile_token: { value: '' },
    turnstile_reason: { value: 'no-script' },
    turnstile_wait_ms: { value: '' },
    turnstile_page_ms: { value: '' }
  };
  const posts = [];
  let onSubmit;
  const slot = {
    dataset: { sitekey: '1x00000000000000000000AA', action: 'mcp-signin', ...(hold ? { hold: '' } : {}) }
  };
  const button = { disabled: false };
  const note = { dataset: {}, textContent: '', hidden: true };
  const form = {
    querySelector: (selector) => {
      if (selector === '.ts-slot') return slot;
      if (selector === '.ts-note') return note;
      if (selector === 'button[type="submit"]') return button;
      const name = /name="([^"]+)"/.exec(selector)?.[1];
      return name ? fields[name] : null;
    },
    addEventListener: (_type, listener) => void (onSubmit = listener),
    submit: () => void posts.push(Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, v.value])))
  };
  const script = {};
  let options;
  const resets = [];
  const shown = [];
  const window = {
    addEventListener: (type, listener) => void (type === 'pageshow' && shown.push(listener))
  };
  runInNewContext(AUTHORIZE_TURNSTILE_JS, {
    window,
    document: {
      querySelector: (selector) => (selector === 'form[data-turnstile]' ? form : null),
      createElement: () => script,
      head: { appendChild: () => {} }
    },
    setTimeout: (run, ms) => {
      const id = nextId++;
      timers.push({ id, at: now + ms, run });
      return id;
    },
    clearTimeout: (id) => void (timers = timers.filter((t) => t.id !== id)),
    Date: { now: () => now }
  });
  return {
    posts,
    slot,
    button,
    note,
    resets,
    script,
    options: () => options,
    /** Cloudflare's script arrives, with the widget, or without its API. */
    load(api = true) {
      if (api) {
        window.turnstile = {
          render: (_slot, given) => ((options = given), 'widget-1'),
          reset: (id) => void resets.push(id)
        };
      }
      window.librarianTurnstileLoaded();
    },
    blocked: () => script.onerror(),
    /** The page comes back from the browser's cache (Back after the post). */
    restored: () => shown.forEach((listener) => listener({ persisted: true })),
    /** A press of the button, or of Return; says whether the page stopped the browser's own post. */
    press: () => {
      let stopped = false;
      onSubmit({ preventDefault: () => void (stopped = true) });
      return stopped;
    },
    /** Moves the clock on, running each timer as it comes due. */
    wait(ms) {
      const until = now + ms;
      for (;;) {
        const due = timers.filter((t) => t.at <= until).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        timers = timers.filter((t) => t !== due);
        now = due.at;
        due.run();
      }
      now = until;
    }
  };
}

test('the words are the ones the owner accepted, word for word', () => {
  assert.equal(
    BLOCKED,
    'Your browser didn’t load the check that confirms you’re not a bot. If you use a content or ad blocker, turn it off for this site and reload the page, or try another browser.'
  );
  assert.equal(UNSUPPORTED, 'This browser can’t run the check that confirms you’re not a bot. Try another browser.');
  assert.equal(
    STUCK,
    'The check that confirms you’re not a bot didn’t finish. Reload the page to try again, or try another browser.'
  );
  assert.equal(STILL, ' You can still sign in.');
  assert.equal(CHECKING, 'Checking your browser…');
  assert.equal(ASKING, 'Check the box above to continue.');
});

test('the slot carries what the script reads, and the script is safe inline', () => {
  const observe = turnstileSlotHtml('0xKEY', 'mcp-signin', false);
  assert.match(observe, /<div class="ts-slot" data-sitekey="0xKEY" data-action="mcp-signin"><\/div>/);
  assert.match(observe, /name="turnstile_reason" value="no-script"/, 'a post with no script running says so');
  for (const name of ['turnstile_token', 'turnstile_wait_ms', 'turnstile_page_ms']) {
    assert.match(observe, new RegExp(`name="${name}" value=""`));
  }
  assert.match(turnstileSlotHtml('0xKEY', 'mcp-signin', true), /data-action="mcp-signin" data-hold>/);
  assert.match(turnstileSlotHtml('"><x', 'a', false), /data-sitekey="&quot;&gt;&lt;x"/);
  assert.equal(turnstileScriptHtml().match(/<\/script/gi)?.length, 1, 'the script never closes its own tag');
});

test('Cloudflare’s script is asked for explicitly, with the page’s own onload', () => {
  const page = pageScript();
  assert.equal(
    page.script.src,
    'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit&onload=librarianTurnstileLoaded'
  );
  assert.equal(page.script.async, true);
});

test('the widget is always shown, as wide as the form, and retries on its own', () => {
  const page = pageScript();
  page.load();
  const options = page.options();
  assert.equal(options.appearance, 'always', 'Cloudflare’s default: a person sees it work, ask or fail');
  assert.equal(options.size, 'flexible');
  assert.equal(options.sitekey, '1x00000000000000000000AA');
  assert.equal(options.action, 'mcp-signin');
  assert.equal(options.retry, 'auto');
  assert.equal(options['refresh-expired'], 'auto');
  assert.equal(options['retry-interval'], RETRY_INTERVAL_MS);
  assert.ok(RETRY_INTERVAL_MS < GIVE_UP_MS, 'retries fit before the page gives up');
  assert.ok(!options['error-callback']('600010'), 'falsy: Cloudflare goes on retrying');
});

test('the button is held, with a word under the widget, until the widget gives a token', () => {
  const page = pageScript();
  assert.equal(page.button.disabled, true, 'held from the moment the script runs');
  assert.deepEqual([page.note.textContent, page.note.hidden, page.note.dataset.kind], [CHECKING, false, 'wait']);
  assert.equal(page.slot.dataset.turnstile, 'on', 'the slot keeps the widget’s height');
  page.load();
  assert.ok(page.press(), 'a press of Return while held is stopped');
  page.wait(4300);
  assert.equal(page.posts.length, 0, 'no clock sends the form without a token');
  page.options().callback('a-token');
  assert.equal(page.button.disabled, false);
  assert.equal(page.note.hidden, true, 'the widget says Success itself');
  page.wait(700);
  page.press();
  assert.deepEqual(page.posts, [
    { turnstile_token: 'a-token', turnstile_reason: '', turnstile_wait_ms: '4300', turnstile_page_ms: '5000' }
  ]);
});

test('a retryable error keeps the button held, and is forgotten once the retry brings a token', () => {
  const page = pageScript();
  page.load();
  page.options()['error-callback']('600010');
  assert.equal(page.button.disabled, true, 'the first error is not the end');
  assert.equal(page.note.textContent, CHECKING);
  page.wait(2500);
  page.options().callback('a-token');
  page.press();
  assert.deepEqual(page.posts, [
    { turnstile_token: 'a-token', turnstile_reason: '', turnstile_wait_ms: '2500', turnstile_page_ms: '2500' }
  ]);
});

test('while a checkbox shows the page asks for it, and never gives up on the person', () => {
  const page = pageScript();
  page.load();
  page.options()['before-interactive-callback']();
  assert.equal(page.note.textContent, ASKING);
  page.wait(10 * GIVE_UP_MS);
  assert.equal(page.button.disabled, true);
  assert.equal(page.note.textContent, ASKING, 'no give-up while it is the person’s to answer');
  page.options()['after-interactive-callback']();
  assert.equal(page.note.textContent, CHECKING);
  page.options().callback('a-token');
  assert.equal(page.button.disabled, false);
});

test('a retryable error after a token starts the clock again, so a retry that stalls is still said', () => {
  const page = pageScript();
  page.load();
  page.options().callback('a-token');
  page.wait(2 * GIVE_UP_MS);
  assert.equal(page.button.disabled, false, 'the clock stopped with the token: nothing to say');
  page.options()['error-callback']('600010');
  assert.equal(page.button.disabled, true);
  assert.equal(page.note.textContent, CHECKING);
  page.wait(GIVE_UP_MS);
  assert.equal(page.note.textContent, STUCK + STILL, 'not Checking for ever');
  assert.equal(page.button.disabled, false, 'observe: the button comes free');
});

test('retryable errors that keep coming do not push the end away: the first clock still runs out', () => {
  const page = pageScript();
  page.load();
  for (let waited = 0; waited < GIVE_UP_MS + RETRY_INTERVAL_MS; waited += RETRY_INTERVAL_MS) {
    page.options()['error-callback']('600010');
    page.wait(RETRY_INTERVAL_MS);
  }
  assert.equal(page.note.textContent, STUCK + STILL);
  assert.equal(page.button.disabled, false);
});

test('a checkbox that shows after the clock gave up is asked for, not called a failure', () => {
  const page = pageScript();
  page.load();
  page.wait(GIVE_UP_MS);
  assert.equal(page.note.textContent, STUCK + STILL);
  page.options()['before-interactive-callback']();
  assert.equal(page.note.textContent, ASKING, 'the hint follows the widget');
  page.wait(10 * GIVE_UP_MS);
  assert.equal(page.note.textContent, ASKING);
  page.options()['after-interactive-callback']();
  page.wait(GIVE_UP_MS);
  assert.equal(page.note.textContent, STUCK + STILL, 'and the clock runs again once the checkbox is gone');
});

test('observe: a check that cannot run is said before any press, and the button comes free', () => {
  const blocked = pageScript();
  blocked.wait(3500);
  blocked.blocked();
  assert.deepEqual([blocked.note.textContent, blocked.note.dataset.kind], [BLOCKED + STILL, 'wait']);
  assert.equal(blocked.button.disabled, false, 'observe refuses nobody');
  assert.equal(blocked.slot.dataset.turnstile, 'none', 'no room kept for a widget that did not come');
  blocked.wait(500);
  blocked.press();
  assert.deepEqual(blocked.posts, [
    { turnstile_token: '', turnstile_reason: 'script-blocked', turnstile_wait_ms: '3500', turnstile_page_ms: '4000' }
  ]);

  const empty = pageScript();
  empty.load(false);
  assert.equal(empty.note.textContent, BLOCKED + STILL);
  empty.press();
  assert.equal(empty.posts[0].turnstile_reason, 'script-empty');

  const unsupported = pageScript();
  unsupported.load();
  unsupported.options()['unsupported-callback']();
  assert.equal(unsupported.note.textContent, UNSUPPORTED + STILL);
  unsupported.press();
  assert.equal(unsupported.posts[0].turnstile_reason, 'unsupported');

  for (const code of FINAL_CODES) {
    const page = pageScript();
    page.load();
    page.options()['error-callback'](code);
    assert.equal(page.note.textContent, STUCK + STILL, code);
    page.press();
    assert.equal(page.posts[0].turnstile_reason, `error:${code}`);
  }
});

test('a widget that gives nothing in time is said too, by what it was doing', () => {
  const never = pageScript();
  never.wait(GIVE_UP_MS - 1);
  assert.equal(never.button.disabled, true, 'not before');
  never.wait(1);
  assert.equal(never.note.textContent, BLOCKED + STILL, 'the script never came');
  never.press();
  assert.equal(never.posts[0].turnstile_reason, 'loading-timeout');
  assert.equal(never.posts[0].turnstile_wait_ms, String(GIVE_UP_MS));

  const quiet = pageScript();
  quiet.load();
  quiet.wait(GIVE_UP_MS);
  assert.equal(quiet.note.textContent, STUCK + STILL);
  quiet.press();
  assert.equal(quiet.posts[0].turnstile_reason, 'solving-timeout');

  const failing = pageScript();
  failing.load();
  failing.options()['error-callback']('600010');
  failing.wait(3000);
  failing.options()['error-callback']('300030');
  failing.wait(GIVE_UP_MS);
  failing.press();
  assert.equal(failing.posts[0].turnstile_reason, 'error:300030', 'the last error is the reason');

  const late = pageScript();
  late.load();
  late.wait(GIVE_UP_MS);
  late.options().callback('a-late-token');
  assert.equal(late.note.hidden, true, 'a token that comes after all is taken');
  late.press();
  assert.equal(late.posts[0].turnstile_token, 'a-late-token');
  assert.equal(late.posts[0].turnstile_reason, '');
});

test('enforce: with no token the button stays held and the page says what to do, as an error', () => {
  const blocked = pageScript({ hold: true });
  blocked.blocked();
  assert.deepEqual([blocked.note.textContent, blocked.note.dataset.kind], [BLOCKED, 'stop']);
  assert.equal(blocked.button.disabled, true, 'that post would only be refused');
  assert.ok(blocked.press());
  assert.equal(blocked.posts.length, 0);

  const unsupported = pageScript({ hold: true });
  unsupported.load();
  unsupported.options()['unsupported-callback']();
  assert.deepEqual([unsupported.note.textContent, unsupported.button.disabled], [UNSUPPORTED, true]);

  const stuck = pageScript({ hold: true });
  stuck.load();
  stuck.wait(GIVE_UP_MS);
  assert.equal(stuck.note.textContent, STUCK);
  assert.equal(stuck.button.disabled, true);
  stuck.options().callback('a-late-token');
  assert.equal(stuck.button.disabled, false, 'a token that comes later frees it');
  stuck.press();
  assert.equal(stuck.posts[0].turnstile_token, 'a-late-token');

  const passing = pageScript({ hold: true });
  passing.load();
  passing.options().callback('a-token');
  assert.equal(passing.button.disabled, false);
});

test('a token that expires holds the button again until the widget’s own refresh', () => {
  const page = pageScript();
  page.load();
  page.options().callback('a-token');
  page.wait(300_000);
  page.options()['expired-callback']();
  assert.equal(page.button.disabled, true);
  assert.equal(page.note.textContent, CHECKING);
  assert.ok(page.press());
  assert.equal(page.posts.length, 0, 'an expired token is never posted');
  page.options().callback('a-new-token');
  page.press();
  assert.equal(page.posts[0].turnstile_token, 'a-new-token');
});

test('one press, one post: a second press is stopped, and the browser’s own post always is', () => {
  const page = pageScript();
  page.load();
  page.options().callback('a-token');
  assert.ok(page.press(), 'the form goes by form.submit(), so the browser’s own post is stopped');
  assert.equal(page.posts.length, 1);
  assert.ok(page.press(), 'a press after the post is stopped, not sent again by the browser');
  page.wait(10_000);
  assert.equal(page.posts.length, 1, 'one press, one post');
});

test('back from the browser’s cache after a post, the spent token is replaced before the next press', () => {
  const page = pageScript();
  page.load();
  page.options().callback('a-token');
  page.press();
  assert.equal(page.posts.length, 1);
  page.restored();
  assert.deepEqual(page.resets, ['widget-1'], 'the widget is asked for a new token');
  assert.equal(page.button.disabled, true, 'held until it comes');
  page.press();
  assert.equal(page.posts.length, 1, 'the spent token is not posted again');
  page.options().callback('a-new-token');
  page.press();
  assert.equal(page.posts.length, 2, 'a press after Back posts again');
  assert.equal(page.posts[1].turnstile_token, 'a-new-token');
});
