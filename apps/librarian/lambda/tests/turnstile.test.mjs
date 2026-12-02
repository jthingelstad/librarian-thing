/**
 * Turnstile on the email-sending /auth actions (2026-10-14). Observe mode
 * records and never refuses; enforce refuses only a missing or failed
 * token, never our own outage; one token serves one address for five
 * minutes; the digest tells Jamie which firewall catches were people.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EXPECTED_WIDGETS,
  SITEVERIFY_URL,
  checkTurnstile,
  readTurnstileStats,
  statsDay,
  turnstileAllows,
  turnstileClient,
  turnstileClientReport,
  turnstileMode,
  turnstileModes,
  turnstileSiteForSource,
  turnstileTokenFrom,
  turnstileWidgetMismatch
} from '../dist/shared/turnstile.mjs';
import { composeDigest, turnstileModeNote, turnstileSummary } from '../dist/shared/subscribe-digest.mjs';
import { subscriberStatus } from '../dist/shared/buttondown.mjs';

/** A DynamoDB stand-in holding items by pk/sk; enough for Get/Put/Update. */
function fakeDb() {
  const items = new Map();
  const key = (k) => `${k.pk.S}|${k.sk.S}`;
  return {
    items,
    async send(command) {
      const name = command.constructor.name;
      const input = command.input;
      if (name === 'GetItemCommand') return { Item: items.get(key(input.Key)) };
      if (name === 'PutItemCommand') {
        items.set(key(input.Item), { ...input.Item });
        return {};
      }
      if (name === 'UpdateItemCommand') {
        const item = items.get(key(input.Key)) || { ...input.Key };
        for (const [alias, attr] of Object.entries(input.ExpressionAttributeNames || {})) {
          if (!input.UpdateExpression.includes(`ADD ${alias}`)) continue;
          item[attr] = { N: String(Number(item[attr]?.N || '0') + 1) };
        }
        items.set(key(input.Key), item);
        return {};
      }
      throw new Error(`unexpected ${name}`);
    }
  };
}

function siteverifyAnswering(...answers) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, body: String(init.body) });
    const answer = answers[Math.min(calls.length - 1, answers.length - 1)];
    if (answer instanceof Error) throw answer;
    return new Response(JSON.stringify(answer), { status: 200, headers: { 'content-type': 'application/json' } });
  };
  return { calls, fetchImpl };
}

async function withEnv(env, fn) {
  const saved = {};
  for (const [name, value] of Object.entries(env)) {
    saved[name] = process.env[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

const event = { native: true, headers: { 'cloudfront-viewer-address': '203.0.113.9:443' } };
const ENV = { TABLE_NAME: 'test-table', TURNSTILE_SECRET_KEY: 'test-secret', TURNSTILE_MODE: undefined };

test('the token is read from the JSON field or the widget-posted form field', () => {
  assert.equal(turnstileTokenFrom({ turnstile_token: ' abc ' }), 'abc');
  assert.equal(turnstileTokenFrom({ 'cf-turnstile-response': 'xyz' }), 'xyz');
  assert.equal(turnstileTokenFrom({}), '');
  assert.equal(turnstileTokenFrom({ turnstile_token: 'a'.repeat(3000) }).length, 2048);
});

test('enforce refuses only a missing or failed token; observe never refuses', () => {
  for (const result of ['pass', 'fail', 'missing', 'error', 'unconfigured']) {
    assert.equal(turnstileAllows('observe', result), true, result);
  }
  assert.equal(turnstileAllows('enforce', 'pass'), true);
  assert.equal(turnstileAllows('enforce', 'fail'), false);
  assert.equal(turnstileAllows('enforce', 'missing'), false);
  // Our outage or our missing key never locks a reader out.
  assert.equal(turnstileAllows('enforce', 'error'), true);
  assert.equal(turnstileAllows('enforce', 'unconfigured'), true);
});

test('observe mode is the default and lets a missing token through, counted', async () => {
  const db = fakeDb();
  await withEnv(ENV, async () => {
    const verdict = await checkTurnstile({ token: '', event, emailHash: 'h1', surface: 'subscribe' }, { db });
    assert.equal(verdict.mode, 'observe');
    assert.equal(verdict.result, 'missing');
    assert.equal(verdict.allowed, true);
    const stats = await readTurnstileStats(statsDay(), db);
    assert.equal(stats.unknown.subscribe.missing, 1, 'a check that names no site is counted as unknown');
  });
});

// 2026-10-20: the Weekly Thing website enforces; Thingy sign-in and the MCP
// email step keep observing until Jamie says otherwise.
test('the mode is per site: the weekly site enforces by default, the others observe', async () => {
  const SITE_ENV = {
    TURNSTILE_MODE: undefined,
    TURNSTILE_MODE_WEEKLY: undefined,
    TURNSTILE_MODE_THINGY: undefined,
    TURNSTILE_MODE_MCP: undefined
  };
  await withEnv(SITE_ENV, async () => {
    assert.equal(turnstileMode(), 'observe', 'no site: the global default');
    assert.equal(turnstileMode('weekly'), 'enforce');
    assert.equal(turnstileMode('thingy'), 'observe');
    assert.equal(turnstileMode('mcp'), 'observe');
    assert.deepEqual(turnstileModes(), { weekly: 'enforce', thingy: 'observe', mcp: 'observe' });
  });
  // The stack's parameter turns the weekly site back to observe.
  await withEnv({ ...SITE_ENV, TURNSTILE_MODE_WEEKLY: 'observe' }, async () => {
    assert.equal(turnstileMode('weekly'), 'observe');
    assert.equal(turnstileMode('thingy'), 'observe');
  });
  // A global setting covers every site that has no override of its own.
  await withEnv({ ...SITE_ENV, TURNSTILE_MODE: 'enforce', TURNSTILE_MODE_MCP: 'off' }, async () => {
    assert.equal(turnstileMode('weekly'), 'enforce');
    assert.equal(turnstileMode('thingy'), 'enforce');
    assert.equal(turnstileMode('mcp'), 'off');
  });
  await withEnv({ ...SITE_ENV, TURNSTILE_MODE_WEEKLY: 'nonsense' }, async () => {
    assert.equal(turnstileMode('weekly'), 'enforce', 'an unknown value is ignored');
  });
  // Thingy and Release Notes' server say so in `source`; every weekly form
  // source is the weekly site.
  assert.equal(turnstileSiteForSource('thingy'), 'thingy');
  assert.equal(turnstileSiteForSource('release-notes'), 'release-notes');
  for (const source of ['site', 'hero', 'footer', 'issue', 'about', 'mid1', 'blog-home', 'blog-post']) {
    assert.equal(turnstileSiteForSource(source), 'weekly');
  }
});

test('a missing token is refused on the weekly site and let through on Thingy sign-in', async () => {
  const db = fakeDb();
  await withEnv({ ...ENV, TURNSTILE_MODE_WEEKLY: undefined, TURNSTILE_MODE_THINGY: undefined }, async () => {
    const weekly = await checkTurnstile(
      { token: '', event, emailHash: 'h1', surface: 'subscribe', site: 'weekly' },
      { db }
    );
    assert.equal(weekly.mode, 'enforce');
    assert.equal(weekly.site, 'weekly');
    assert.equal(weekly.result, 'missing');
    assert.equal(weekly.allowed, false);

    const thingy = await checkTurnstile(
      { token: '', event, emailHash: 'h1', surface: 'check', site: 'thingy' },
      { db }
    );
    assert.equal(thingy.mode, 'observe');
    assert.equal(thingy.result, 'missing');
    assert.equal(thingy.allowed, true);

    const mcp = await checkTurnstile({ token: '', event, emailHash: 'h1', surface: 'mcp_signin', site: 'mcp' }, { db });
    assert.equal(mcp.mode, 'observe');
    assert.equal(mcp.allowed, true);
  });
});

test('the digest names each site’s mode', () => {
  assert.equal(
    turnstileModeNote({ weekly: 'enforce', thingy: 'observe', mcp: 'observe' }),
    'enforcing on the weekly site; observing Thingy sign-in and MCP sign-in (nobody refused)'
  );
  assert.equal(
    turnstileModeNote({ weekly: 'enforce', thingy: 'enforce', mcp: 'enforce' }),
    'enforcing on the weekly site, Thingy sign-in and MCP sign-in'
  );
  assert.equal(
    turnstileModeNote({ weekly: 'observe', thingy: 'off', mcp: 'observe' }),
    'observing the weekly site and MCP sign-in (nobody refused); off for Thingy sign-in'
  );
});

test('enforce mode refuses a failed token and sends the visitor IP to Cloudflare', async () => {
  const db = fakeDb();
  const { calls, fetchImpl } = siteverifyAnswering({ success: false, 'error-codes': ['invalid-input-response'] });
  await withEnv({ ...ENV, TURNSTILE_MODE: 'enforce' }, async () => {
    const verdict = await checkTurnstile({ token: 'bad', event, emailHash: 'h1', surface: 'check' }, { db, fetchImpl });
    assert.equal(verdict.result, 'fail');
    assert.equal(verdict.allowed, false);
    assert.deepEqual(verdict.codes, ['invalid-input-response']);
  });
  assert.equal(calls[0].url, SITEVERIFY_URL);
  assert.match(calls[0].body, /secret=test-secret/);
  assert.match(calls[0].body, /response=bad/);
  assert.match(calls[0].body, /remoteip=203.0.113.9/);
});

test('Cloudflare unreachable, a rejected secret, or no secret is our fault and never refuses', async () => {
  await withEnv({ ...ENV, TURNSTILE_MODE: 'enforce' }, async () => {
    const down = siteverifyAnswering(new Error('timeout'));
    const a = await checkTurnstile(
      { token: 't', event, emailHash: 'h', surface: 'subscribe' },
      { db: fakeDb(), fetchImpl: down.fetchImpl }
    );
    assert.equal(a.result, 'error');
    assert.equal(a.allowed, true);

    const badSecret = siteverifyAnswering({ success: false, 'error-codes': ['invalid-input-secret'] });
    const b = await checkTurnstile(
      { token: 't', event, emailHash: 'h', surface: 'subscribe' },
      { db: fakeDb(), fetchImpl: badSecret.fetchImpl }
    );
    assert.equal(b.result, 'error');
    assert.equal(b.allowed, true);
  });
  await withEnv({ ...ENV, TURNSTILE_MODE: 'enforce', TURNSTILE_SECRET_KEY: undefined }, async () => {
    const c = await checkTurnstile({ token: 't', event, emailHash: 'h', surface: 'subscribe' }, { db: fakeDb() });
    assert.equal(c.result, 'unconfigured');
    assert.equal(c.allowed, true);
  });
});

test('one passed token serves the check and the subscribe for the same address, and no other', async () => {
  const db = fakeDb();
  const { calls, fetchImpl } = siteverifyAnswering({
    success: true,
    action: 'subscribe',
    hostname: 'weekly.thingelstad.com'
  });
  await withEnv({ ...ENV, TURNSTILE_MODE: 'enforce' }, async () => {
    const check = await checkTurnstile(
      { token: 'tok', event, emailHash: 'reader', surface: 'check' },
      { db, fetchImpl }
    );
    const subscribe = await checkTurnstile(
      { token: 'tok', event, emailHash: 'reader', surface: 'subscribe' },
      { db, fetchImpl }
    );
    assert.equal(check.result, 'pass');
    assert.equal(subscribe.result, 'pass');
    assert.equal(subscribe.reused, true);
    assert.equal(calls.length, 1, 'Cloudflare is asked once; the token is single-use there');

    const other = await checkTurnstile(
      { token: 'tok', event, emailHash: 'victim', surface: 'subscribe' },
      { db, fetchImpl }
    );
    assert.equal(other.result, 'fail');
    assert.deepEqual(other.codes, ['token-other-address']);
    assert.equal(other.allowed, false);
  });
  // The cache row is keyed by a hash, never the token itself.
  assert.equal(
    [...db.items.keys()].some((k) => k.includes('tok|')),
    false
  );
});

test('a remembered token is used up after three requests and forgotten after five minutes', async () => {
  const { fetchImpl } = siteverifyAnswering(
    { success: true, hostname: 'weekly.thingelstad.com', action: 'subscribe' },
    { success: false, 'error-codes': ['timeout-or-duplicate'] }
  );
  await withEnv(ENV, async () => {
    const db = fakeDb();
    const results = [];
    for (let i = 0; i < 4; i += 1) {
      results.push(
        (await checkTurnstile({ token: 'tok', event, emailHash: 'r', surface: 'resend' }, { db, fetchImpl })).result
      );
    }
    assert.deepEqual(results, ['pass', 'pass', 'pass', 'fail']);

    const later = fakeDb();
    const start = Date.parse('2026-10-14T14:00:00Z');
    await checkTurnstile(
      { token: 'old', event, emailHash: 'r', surface: 'check' },
      { db: later, fetchImpl, now: () => start }
    );
    const expired = await checkTurnstile(
      { token: 'old', event, emailHash: 'r', surface: 'subscribe' },
      { db: later, fetchImpl, now: () => start + 6 * 60_000 }
    );
    assert.equal(expired.reused, false, 'an old verdict is not trusted; Cloudflare is asked again');
    assert.equal(expired.result, 'fail');
  });
});

test('a Buttondown blocked record is not a reader', () => {
  assert.equal(subscriberStatus({ type: 'blocked' }), 'inactive');
  assert.equal(subscriberStatus({ type: 'regular' }), 'active');
});

const row = (over) => ({
  sk: '2026-10-13T16:10:50Z#abcd',
  at: '2026-10-13T16:10:50Z',
  email: 'reader@example.com',
  source: 'hero',
  outcome: 'subscribed',
  ...over
});

test('a firewalled address recorded as subscribed is not counted as a reader', () => {
  const mail = composeDigest(
    [row({ email: 'nickolad79@hotmail.com' }), row({ email: 'real@example.com', turnstile: 'pass' })],
    [{ email: 'nickolad79@hotmail.com', creation_date: '2026-10-13T16:10:51Z' }],
    new Date('2026-10-14T12:00:00Z')
  );
  assert.ok(mail);
  assert.match(mail.text, /1 subscribe attempt in the last day did not end with a reader on the list \(1 did\)/);
  assert.match(
    mail.text,
    /THROUGH OUR FORM[\s\S]*nickolad79@hotmail.com — Tue 11:10 AM, hero form\n  blocked subscriber — before Turnstile/
  );
  assert.doesNotMatch(mail.text, /STRAIGHT TO BUTTONDOWN/);
});

test('firewall catches name their Turnstile result, and a bot run is one line', () => {
  const run = Array.from({ length: 26 }, (_, i) => ({
    email: `bot${i}+d05425@hotmail.com`,
    creation_date: `2026-10-13T13:2${Math.min(4, Math.floor(i / 6))}:00Z`
  }));
  const mail = composeDigest(
    [
      row({ email: 'askiba@example.com', outcome: 'blocked', turnstile: 'pass' }),
      row({ email: 'askiba@example.com', outcome: 'blocked', turnstile: 'pass' }),
      row({ email: 'dotted.g.m.a.il@example.com', outcome: 'blocked', turnstile: 'fail' })
    ],
    [...run, { email: 'loner@example.com', creation_date: '2026-10-13T20:00:00Z' }],
    new Date('2026-10-14T12:00:00Z')
  );
  assert.ok(mail);
  assert.match(mail.text, /askiba@example.com — .*\n  blocked subscriber — passed Turnstile, so probably a person/);
  assert.equal(mail.text.match(/askiba@example.com/g).length, 1, 'a retried address is one line');
  assert.match(mail.text, /dotted.g.m.a.il@example.com[^\n]*\n  blocked subscriber — failed Turnstile/);
  assert.match(
    mail.text,
    /STRAIGHT TO BUTTONDOWN[\s\S]*- 26 addresses ending \+d05425@hotmail.com — Tue 8:20 AM to Tue 8:24 AM\n  one bot run/
  );
  assert.match(mail.text, /loner@example.com/);
  assert.doesNotMatch(mail.text, /bot7\+d05425/);
  // 2 through the form + 27 direct.
  assert.match(mail.text, /^29 subscribe attempts .* \(none did\)/);
});

test('observe mode lists what went ahead without passing, and the day’s tally', () => {
  // A day counted before 2026-11-28 has no sites: it reads as it always did.
  const stats = { unknown: { subscribe: { pass: 8, fail: 2, missing: 1 }, check: { pass: 12 }, mcp_signin: {} } };
  const mail = composeDigest(
    [row({ email: 'sneaky@example.com', turnstile: 'missing' }), row({ email: 'fine@example.com', turnstile: 'pass' })],
    [],
    new Date('2026-10-14T12:00:00Z'),
    { stats, mode: 'observe' }
  );
  assert.ok(mail, 'an unverified subscribe alone is worth an email');
  assert.match(
    mail.text,
    /WENT AHEAD WITHOUT PASSING TURNSTILE[\s\S]*sneaky@example.com[^\n]*\n  subscribed — no Turnstile token/
  );
  assert.doesNotMatch(mail.text, /fine@example.com/);
  assert.match(
    mail.text,
    /Turnstile yesterday \(observing the weekly site, Thingy sign-in and MCP sign-in \(nobody refused\)\): subscribe 8 passed, 2 failed, 1 no token; address check \/ sign-in 12 passed\./
  );
  assert.equal(turnstileSummary({}, 'observe'), '');
  assert.match(
    turnstileSummary({ unknown: { subscribe: { pass: 1 } } }, { weekly: 'enforce', thingy: 'observe', mcp: 'observe' }),
    /^Turnstile yesterday \(enforcing on the weekly site; observing Thingy sign-in and MCP sign-in \(nobody refused\)\): subscribe 1 passed\.$/
  );
});

test('a clean day stays silent even with a Turnstile tally', () => {
  assert.equal(
    composeDigest([row({ turnstile: 'pass' })], [], new Date('2026-10-14T12:00:00Z'), {
      stats: { weekly: { subscribe: { pass: 1 } } }
    }),
    null
  );
});

test('refused attempts are listed, capped, so a real person refused can be found', () => {
  const refused = Array.from({ length: 12 }, (_, i) =>
    row({ email: `r${i}@example.com`, outcome: 'turnstile_refused', turnstile: 'fail' })
  );
  const mail = composeDigest(refused, [], new Date('2026-10-14T12:00:00Z'), { mode: 'enforce' });
  assert.ok(mail);
  assert.match(mail.text, /REFUSED BY TURNSTILE[\s\S]*r0@example.com[\s\S]*- and 2 more/);
  assert.doesNotMatch(mail.text, /r11@example.com/);
});

// 2026-11-28: Release Notes' server is a site of its own that never refuses,
// so its token-less checks stop counting as Thingy's.
test('Release Notes’ server is its own site, never refused whatever the settings say', async () => {
  const db = fakeDb();
  await withEnv(
    { ...ENV, TURNSTILE_MODE: 'enforce', TURNSTILE_MODE_THINGY: 'enforce', TURNSTILE_MODE_WEEKLY: undefined },
    async () => {
      assert.equal(turnstileMode('release-notes'), 'observe');
      const notes = await checkTurnstile(
        { token: '', event, emailHash: 'h1', surface: 'check', site: 'release-notes', source: 'release-notes' },
        { db }
      );
      assert.equal(notes.site, 'release-notes');
      assert.equal(notes.result, 'missing', 'still recorded as what it is: no token');
      assert.equal(notes.allowed, true);
      // Thingy enforcing refuses Thingy's own missing token, not Release Notes'.
      const thingy = await checkTurnstile(
        { token: '', event, emailHash: 'h1', surface: 'check', site: 'thingy' },
        { db }
      );
      assert.equal(thingy.allowed, false);
      // The mode note still lists only the three sites with a setting.
      assert.deepEqual(Object.keys(turnstileModes()), ['weekly', 'thingy', 'mcp']);
    }
  );
  const stats = await withEnv(ENV, () => readTurnstileStats(statsDay(), db));
  assert.deepEqual(stats['release-notes'], { check: { missing: 1 } });
  assert.deepEqual(stats.thingy, { check: { missing: 1 } });
});

test('the tally is keyed by site, and a day from before the split still reads', async () => {
  const db = fakeDb();
  db.items.set(`turnstile#stats|2026-11-27`, {
    pk: { S: 'turnstile#stats' },
    sk: { S: '2026-11-27' },
    check_missing: { N: '16' },
    subscribe_pass: { N: '3' },
    weekly_subscribe_pass: { N: '2' },
    'release-notes_check_missing': { N: '4' },
    mcp_mcp_signin_pass: { N: '1' },
    ttl: { N: '1' }
  });
  const stats = await withEnv(ENV, () => readTurnstileStats('2026-11-27', db));
  assert.deepEqual(stats, {
    unknown: { check: { missing: 16 }, subscribe: { pass: 3 } },
    weekly: { subscribe: { pass: 2 } },
    'release-notes': { check: { missing: 4 } },
    mcp: { mcp_signin: { pass: 1 } }
  });
  assert.equal(
    turnstileSummary(
      {
        weekly: { subscribe: { pass: 8, fail: 1 } },
        thingy: { check: { missing: 2 } },
        'release-notes': { check: { missing: 16 } }
      },
      { weekly: 'enforce', thingy: 'observe', mcp: 'observe' }
    ),
    'Turnstile yesterday (enforcing on the weekly site; observing Thingy sign-in and MCP sign-in (nobody refused)): ' +
      'the weekly site: subscribe 8 passed, 1 failed | Thingy sign-in: address check / sign-in 2 no token | ' +
      'Release Notes’ server (no widget, never refused): address check / sign-in 16 no token.'
  );
});

// Cloudflare's docs: check the hostname and action of a passing token. The
// table is every page that draws the widget, and every pair seen passing in
// 30 days of logs (2026-10-29 to 2026-11-28).
test('every page that draws the widget passes with its own action', async () => {
  assert.deepEqual(EXPECTED_WIDGETS, {
    'weekly.thingelstad.com': ['subscribe', 'members'],
    'www.thingelstad.com': ['subscribe'],
    'thingy.thingelstad.com': ['thingy-signin'],
    'librarian.thingelstad.com': ['mcp-signin']
  });
  const seen = [
    ['weekly.thingelstad.com', 'subscribe', 'weekly'],
    ['weekly.thingelstad.com', 'members', 'weekly'],
    ['www.thingelstad.com', 'subscribe', 'weekly'],
    ['thingy.thingelstad.com', 'thingy-signin', 'thingy'],
    ['librarian.thingelstad.com', 'mcp-signin', 'mcp']
  ];
  await withEnv({ ...ENV, TURNSTILE_MODE: 'enforce' }, async () => {
    for (const [hostname, action, site] of seen) {
      const { fetchImpl } = siteverifyAnswering({ success: true, hostname, action });
      const verdict = await checkTurnstile(
        { token: `t-${hostname}-${action}`, event, emailHash: 'h', surface: 'subscribe', site },
        { db: fakeDb(), fetchImpl }
      );
      assert.equal(verdict.result, 'pass', `${hostname} ${action}`);
      assert.equal(verdict.allowed, true);
    }
  });
});

test('a pass made on another host or for another action is a fail that says which', async () => {
  assert.equal(turnstileWidgetMismatch('weekly.thingelstad.com', 'subscribe'), '');
  assert.equal(turnstileWidgetMismatch('WEEKLY.thingelstad.com', 'members'), '');
  assert.equal(turnstileWidgetMismatch('evil.example', 'subscribe'), 'hostname-mismatch');
  assert.equal(turnstileWidgetMismatch(undefined, 'subscribe'), 'hostname-mismatch');
  assert.equal(turnstileWidgetMismatch('constructor', 'subscribe'), 'hostname-mismatch');
  assert.equal(turnstileWidgetMismatch('www.thingelstad.com', 'members'), 'action-mismatch');
  assert.equal(turnstileWidgetMismatch('thingy.thingelstad.com', ''), 'action-mismatch');
  assert.equal(turnstileWidgetMismatch('thingy.thingelstad.com', undefined), 'action-mismatch');

  await withEnv({ ...ENV, TURNSTILE_MODE_WEEKLY: undefined, TURNSTILE_MODE: undefined }, async () => {
    const db = fakeDb();
    const { calls, fetchImpl } = siteverifyAnswering({ success: true, hostname: 'evil.example', action: 'subscribe' });
    const first = await checkTurnstile(
      { token: 'elsewhere', event, emailHash: 'h', surface: 'check', site: 'weekly' },
      { db, fetchImpl }
    );
    assert.equal(first.result, 'fail');
    assert.deepEqual(first.codes, ['hostname-mismatch']);
    assert.equal(first.allowed, false, 'the weekly site enforces');
    // The kept verdict is the checked one: the follow-up subscribe fails too.
    const again = await checkTurnstile(
      { token: 'elsewhere', event, emailHash: 'h', surface: 'subscribe', site: 'weekly' },
      { db, fetchImpl }
    );
    assert.equal(again.reused, true);
    assert.equal(again.result, 'fail');
    assert.deepEqual(again.codes, ['hostname-mismatch']);
    assert.equal(calls.length, 1);

    const wrongAction = siteverifyAnswering({ success: true, hostname: 'weekly.thingelstad.com', action: 'login' });
    const b = await checkTurnstile(
      { token: 'other-action', event, emailHash: 'h', surface: 'subscribe', site: 'thingy' },
      { db: fakeDb(), fetchImpl: wrongAction.fetchImpl }
    );
    assert.equal(b.result, 'fail');
    assert.deepEqual(b.codes, ['action-mismatch']);
    assert.equal(b.allowed, true, 'Thingy sign-in observes');
  });
});

test('Cloudflare’s internal-error is its outage, not the visitor’s: it goes ahead under enforce', async () => {
  await withEnv({ ...ENV, TURNSTILE_MODE: 'enforce' }, async () => {
    const http500 = async () => new Response('oops', { status: 500 });
    for (const fetchImpl of [
      siteverifyAnswering({ success: false, 'error-codes': ['internal-error'] }).fetchImpl,
      siteverifyAnswering({ success: false, 'error-codes': ['missing-input-secret'] }).fetchImpl,
      http500
    ]) {
      const db = fakeDb();
      const verdict = await checkTurnstile(
        { token: 't', event, emailHash: 'h', surface: 'subscribe', site: 'weekly' },
        { db, fetchImpl }
      );
      assert.equal(verdict.result, 'error');
      assert.equal(verdict.allowed, true);
      assert.equal(db.items.size, 1, 'an error is never kept as a verdict (only the tally is written)');
    }
  });
});

test('a check’s log line says who asked, coarsely, and never the address, IP, token or user agent', async () => {
  const lines = [];
  const prior = console.log;
  console.log = (line) => lines.push(String(line));
  const ua =
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15';
  try {
    await withEnv({ ...ENV, TURNSTILE_MODE: 'observe', ALLOWED_ORIGIN: 'https://weekly.thingelstad.com' }, async () => {
      const { fetchImpl } = siteverifyAnswering({ success: false, 'error-codes': ['invalid-input-response'] });
      await checkTurnstile(
        {
          token: 'secret-token-value',
          event: {
            native: true,
            headers: {
              'cloudfront-viewer-address': '203.0.113.9:443',
              'user-agent': ua,
              origin: 'https://weekly.thingelstad.com'
            }
          },
          emailHash: 'h',
          surface: 'subscribe',
          site: 'weekly',
          source: 'hero'
        },
        { db: fakeDb(), fetchImpl }
      );
    });
  } finally {
    console.log = prior;
  }
  const line = lines.find((l) => l.includes('turnstile_checked'));
  assert.ok(line);
  const record = JSON.parse(line);
  assert.equal(record.source, 'hero');
  assert.equal(record.client, 'browser');
  assert.equal(record.origin, 'listed');
  assert.equal(record.result, 'fail');
  for (const leak of ['203.0.113.9', 'secret-token-value', 'Macintosh', 'Safari']) {
    assert.equal(line.includes(leak), false, leak);
  }
});

test('the client words', () => {
  const words = (headers) => turnstileClient({ headers });
  assert.deepEqual(words({}), { client: 'empty', origin: 'none' });
  assert.deepEqual(words({ 'user-agent': 'node' }), { client: 'script', origin: 'none' });
  assert.deepEqual(words({ 'user-agent': 'curl/8.7.1' }), { client: 'script', origin: 'none' });
  assert.deepEqual(words({ 'user-agent': 'python-requests/2.32.3' }), { client: 'script', origin: 'none' });
  assert.equal(
    words({
      'user-agent':
        'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) HeadlessChrome/131.0 Safari/537.36'
    }).client,
    'headless'
  );
  assert.equal(
    words({ 'user-agent': 'Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)' }).client,
    'bot'
  );
  assert.equal(
    words({
      'user-agent':
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Mobile/15E148 Safari/604.1'
    }).client,
    'browser'
  );
  assert.equal(words({ 'user-agent': 'SomethingElse/1.0' }).client, 'other');
  assert.equal(words({ origin: 'https://librarian.thingelstad.com' }).origin, 'listed', 'the MCP page posts to itself');
  assert.equal(words({ origin: 'https://evil.example' }).origin, 'other');
});

// 2026-12-02: a server-drawn form (the MCP email step) says why it has no
// token and how long the widget held its button; only the log reads it.
test('the page’s own words are kept small and never trusted', () => {
  assert.deepEqual(turnstileClientReport({ turnstile_reason: 'script-blocked', turnstile_wait_ms: '5003' }), {
    client_reason: 'script-blocked',
    client_wait_ms: 5003
  });
  assert.deepEqual(turnstileClientReport({ turnstile_reason: 'error:110200' }), { client_reason: 'error:110200' });
  assert.deepEqual(turnstileClientReport({ turnstile_reason: '<b>pat@example.com</b>', turnstile_wait_ms: '-4' }), {
    client_reason: 'other'
  });
  assert.deepEqual(turnstileClientReport({ turnstile_wait_ms: '99999999' }), { client_wait_ms: 600000 });
  assert.deepEqual(turnstileClientReport({ turnstile_wait_ms: '5003', turnstile_page_ms: '61000' }), {
    client_wait_ms: 5003,
    client_page_ms: 61000
  });
  assert.deepEqual(turnstileClientReport({ turnstile_page_ms: 'soon' }), {});
  assert.deepEqual(turnstileClientReport({}), {});
  assert.deepEqual(turnstileClientReport(null), {});
});

// 2026-12-02: a sign-in page drawn elsewhere (Thingy's) learns each site's
// mode from the auth door's public /health, to hold or free its button as the
// /authorize page does. The modes only: no key, secret or anything else new.
test('the auth door’s /health says each sign-in page’s Turnstile mode', async () => {
  const { handler } = await import('../dist/auth/handler.mjs');
  const health = async () => {
    const response = await handler(
      { httpMethod: 'GET', path: '/health', headers: {} },
      { awsRequestId: 'turnstile-health-test' }
    );
    assert.equal(response.statusCode, 200);
    return JSON.parse(response.body);
  };
  await withEnv(
    {
      LIBRARIAN_RUNTIME_SECRET_ID: undefined,
      TURNSTILE_MODE: undefined,
      TURNSTILE_MODE_WEEKLY: undefined,
      TURNSTILE_MODE_THINGY: undefined,
      TURNSTILE_MODE_MCP: undefined
    },
    async () => {
      const body = await health();
      assert.deepEqual(body.turnstile_modes, { weekly: 'enforce', thingy: 'observe', mcp: 'observe' });
      assert.doesNotMatch(JSON.stringify(body), /0x4AAAA|secret/i, 'no site key or secret rides along');
    }
  );
  await withEnv(
    { LIBRARIAN_RUNTIME_SECRET_ID: undefined, TURNSTILE_MODE_THINGY: 'enforce', TURNSTILE_MODE_MCP: 'off' },
    async () => {
      const body = await health();
      assert.equal(body.turnstile_modes.thingy, 'enforce');
      assert.equal(body.turnstile_modes.mcp, 'off');
    }
  );
});
