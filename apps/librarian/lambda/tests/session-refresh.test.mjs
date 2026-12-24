import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionToken, emailHash, signPayload, verifyToken } from '../dist/shared/session.mjs';
import { handler as authHandler, sessionRowLive } from '../dist/auth/handler.mjs';
import { dynamodb } from '../dist/shared/aws-clients.mjs';
import { LIBRARIAN_CONTRACT_VERSION } from '../dist/shared/librarian-contract.mjs';

// A refresh marks the session row it replaces, and that row ends 60 seconds
// later. These tests call the real auth route against an in-memory table
// that honours the conditions the route relies on. Time passes by moving a
// stored row's timestamps back, never by sleeping.

const GRACE = 60;
const MARK_CONDITION = 'attribute_exists(pk) AND attribute_not_exists(replaced_at)';

const READER = 'reader@example.com';

function conditionalCheckFailed() {
  const error = new Error('The conditional request failed');
  error.name = 'ConditionalCheckFailedException';
  return error;
}

function fakeTable() {
  const rows = new Map();
  const calls = [];
  const keyOf = (key) => `${key.pk.S}|${key.sk.S}`;
  const table = {
    rows,
    calls,
    // Set to an async function to hold a command before it runs.
    before: null,
    failSessionUpdates: null,
    session(sid) {
      return rows.get(`session#${sid}|session`);
    },
    // Move a replaced row's clock back, as if `seconds` had passed since.
    age(sid, seconds) {
      const row = rows.get(`session#${sid}|session`);
      for (const name of ['replaced_at', 'expires_at', 'ttl']) row[name] = { N: String(Number(row[name].N) - seconds) };
    },
    sessionIds() {
      return [...rows.keys()].filter((key) => key.startsWith('session#')).map((key) => key.slice(8).split('|')[0]);
    },
    putSession(sid, expiresAt) {
      rows.set(`session#${sid}|session`, {
        pk: { S: `session#${sid}` },
        sk: { S: 'session' },
        email_hash: { S: emailHash(READER) },
        expires_at: { N: String(expiresAt) },
        ttl: { N: String(expiresAt) }
      });
    },
    async send(command) {
      const name = command.constructor.name;
      const input = command.input;
      calls.push({ name, input });
      if (table.before) await table.before(name, input);
      if (name === 'UpdateItemCommand' && input.Key.pk.S.startsWith('session#')) {
        if (table.failSessionUpdates) throw table.failSessionUpdates;
        assert.equal(input.ConditionExpression, MARK_CONDITION);
        assert.equal(input.UpdateExpression, 'SET replaced_at = :now, expires_at = :until, #ttl = :until');
        assert.deepEqual(input.ExpressionAttributeNames, { '#ttl': 'ttl' });
        const row = rows.get(keyOf(input.Key));
        if (!row || row.replaced_at) throw conditionalCheckFailed();
        const values = input.ExpressionAttributeValues;
        rows.set(keyOf(input.Key), {
          ...row,
          replaced_at: values[':now'],
          expires_at: values[':until'],
          ttl: values[':until']
        });
        return {};
      }
      if (name === 'UpdateItemCommand') return { Attributes: { count: { N: '1' } } };
      if (name === 'GetItemCommand') return { Item: rows.get(keyOf(input.Key)) };
      if (name === 'PutItemCommand') {
        rows.set(keyOf(input.Item), input.Item);
        return {};
      }
      if (name === 'DeleteItemCommand') {
        rows.delete(keyOf(input.Key));
        return {};
      }
      throw new Error(`Unexpected Dynamo command ${name}`);
    }
  };
  return table;
}

async function withTable(run) {
  const prior = {
    table: process.env.TABLE_NAME,
    secret: process.env.SESSION_SECRET,
    origin: process.env.THINGY_WEB_ORIGIN_TOKEN,
    send: dynamodb.send
  };
  process.env.TABLE_NAME = 'thingy-test-table';
  process.env.SESSION_SECRET = 'test-secret';
  process.env.THINGY_WEB_ORIGIN_TOKEN = 'origin-marker';
  const table = fakeTable();
  dynamodb.send = (command) => table.send(command);
  try {
    await run(table);
  } finally {
    dynamodb.send = prior.send;
    for (const [name, value] of [
      ['TABLE_NAME', prior.table],
      ['SESSION_SECRET', prior.secret],
      ['THINGY_WEB_ORIGIN_TOKEN', prior.origin]
    ]) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

// A signed-in reader: a token and the row its mint wrote.
function signIn(table) {
  const { sessionId, expiresAt, token } = createSessionToken(READER);
  table.putSession(sessionId, expiresAt);
  return { sessionId, token };
}

function bearer(action, token) {
  return authHandler(
    {
      httpMethod: 'POST',
      path: '/auth',
      headers: { authorization: `Bearer ${token}`, origin: 'https://thingy.thingelstad.com' },
      body: JSON.stringify({ action })
    },
    { awsRequestId: `refresh-${action}` }
  );
}

// The web client's probe: the HttpOnly cookie, the origin marker, the contract header.
function cookieProbe(token) {
  return authHandler(
    {
      httpMethod: 'POST',
      path: '/auth',
      cookies: [`__Host-thingy_session=${token}`],
      headers: {
        'x-thingy-origin': 'origin-marker',
        'x-librarian-contract-version': LIBRARIAN_CONTRACT_VERSION,
        origin: 'https://thingy.thingelstad.com'
      },
      body: JSON.stringify({ action: 'session' })
    },
    { awsRequestId: 'refresh-probe' }
  );
}

function assertSignInAgain(response) {
  assert.equal(response.statusCode, 401);
  assert.deepEqual(JSON.parse(response.body), { error: 'Sign in again to continue.' });
}

function sessionCookieLines(response) {
  return (response.cookies || []).filter((entry) => entry.startsWith('__Host-thingy_session='));
}

function assertSetsSessionCookie(response) {
  const lines = sessionCookieLines(response);
  assert.equal(lines.length, 1);
  assert.doesNotMatch(lines[0], /^__Host-thingy_session=;/);
  assert.ok(verifyToken(lines[0].split(';')[0].split('=')[1]));
}

// Hold every request at the mark of `sessionId` until `count` of them are
// there, so they have all seen the old row as active and written a new row.
function meetAtMark(table, sessionId, count) {
  let waiting = 0;
  let release;
  const allReady = new Promise((resolve) => (release = resolve));
  table.before = async (name, input) => {
    if (name !== 'UpdateItemCommand' || input.Key.pk.S !== `session#${sessionId}`) return;
    waiting += 1;
    if (waiting === count) release();
    await allReady;
  };
  return () => waiting;
}

test('sessionRowLive: a row ends by the clock, at its expiry or 60 seconds after it was replaced', () => {
  const now = 2_000_000_000;
  const row = (fields) =>
    Object.fromEntries(Object.entries(fields).map(([name, value]) => [name, { N: String(value) }]));
  assert.equal(sessionRowLive(undefined, now), false);
  assert.equal(sessionRowLive(row({ expires_at: now + 1000 }), now), true);
  assert.equal(sessionRowLive(row({ expires_at: now }), now), false);
  // Replaced: live inside the window, ended at its end.
  assert.equal(sessionRowLive(row({ expires_at: now + 1, replaced_at: now - GRACE + 1 }), now), true);
  assert.equal(sessionRowLive(row({ expires_at: now, replaced_at: now - GRACE }), now), false);
  // Ended past the window even if the stored expiry was never shortened.
  assert.equal(sessionRowLive(row({ expires_at: now + 1000, replaced_at: now - GRACE }), now), false);
});

test('a refresh marks the row it replaces to end in 60 seconds', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    const before = Math.floor(Date.now() / 1000);
    const response = await bearer('refresh_session', token);
    const after = Math.floor(Date.now() / 1000);
    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.equal(body.status, 'refreshed');
    const newSid = verifyToken(body.token).sid;
    assert.notEqual(newSid, sessionId);
    assert.deepEqual(table.sessionIds().sort(), [sessionId, newSid].sort());

    const old = table.session(sessionId);
    const replacedAt = Number(old.replaced_at.N);
    assert.ok(replacedAt >= before && replacedAt <= after);
    assert.equal(Number(old.expires_at.N), replacedAt + GRACE);
    assert.equal(Number(old.ttl.N), replacedAt + GRACE);
    // The new row is an ordinary one.
    assert.equal(table.session(newSid).replaced_at, undefined);
    assert.ok(Number(table.session(newSid).expires_at.N) > after + 86400);
  });
});

test('the replaced row is an ended session once the window has passed', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    await bearer('refresh_session', token);
    assert.equal(sessionRowLive(table.session(sessionId)), true);
    table.age(sessionId, GRACE);
    // The row is still stored (the TTL sweep has not run); the clock ends it.
    assert.ok(table.session(sessionId));
    assert.equal(sessionRowLive(table.session(sessionId)), false);
  });
});

test('after the window the replaced token refreshes nothing: the answer an ended session gets', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    const first = await bearer('refresh_session', token);
    const newSid = verifyToken(JSON.parse(first.body).token).sid;
    table.age(sessionId, GRACE);

    // What a session with no row (signed out) gets today.
    const { token: signedOutToken } = createSessionToken(READER);
    const signedOut = await bearer('refresh_session', signedOutToken);
    assertSignInAgain(signedOut);

    const again = await bearer('refresh_session', token);
    assertSignInAgain(again);
    assert.equal(again.body, signedOut.body);
    assert.deepEqual(sessionCookieLines(again), []);
    // The live session is untouched and no new row appeared.
    assert.deepEqual(table.sessionIds().sort(), [sessionId, newSid].sort());
    assert.equal(table.session(newSid).replaced_at, undefined);

    // The web client's probe with the replaced token: a calm signed-out 200.
    const probe = await cookieProbe(token);
    assert.equal(probe.statusCode, 200);
    assert.deepEqual(JSON.parse(probe.body), { authenticated: false });
    assert.match(sessionCookieLines(probe)[0], /^__Host-thingy_session=;/);
    assert.deepEqual(table.sessionIds().sort(), [sessionId, newSid].sort());
  });
});

test('inside the window the replaced token still refreshes, and does not stretch the window', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    await bearer('refresh_session', token);
    table.age(sessionId, GRACE - 5);
    const marked = { ...table.session(sessionId) };

    const again = await bearer('refresh_session', token);
    assert.equal(again.statusCode, 200);
    assert.equal(JSON.parse(again.body).status, 'refreshed');
    assertSetsSessionCookie(again);
    assert.equal(table.sessionIds().length, 3);
    assert.deepEqual(table.session(sessionId), marked);

    // Five seconds later it is over.
    table.age(sessionId, 5);
    assertSignInAgain(await bearer('refresh_session', token));
  });
});

test('the new token from a refresh refreshes in turn', async () => {
  await withTable(async (table) => {
    const { token } = signIn(table);
    const first = JSON.parse((await bearer('refresh_session', token)).body);
    const firstSid = verifyToken(first.token).sid;
    const second = await bearer('refresh_session', first.token);
    assert.equal(second.statusCode, 200);
    assert.ok(table.session(firstSid).replaced_at);
    assert.equal(table.session(verifyToken(JSON.parse(second.body).token).sid).replaced_at, undefined);
  });
});

test('two refreshes of one token at the same moment both succeed and neither clears the cookie', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    const waiting = meetAtMark(table, sessionId, 2);
    const responses = await Promise.all([bearer('refresh_session', token), bearer('refresh_session', token)]);
    assert.equal(waiting(), 2);
    assert.deepEqual(
      responses.map((response) => response.statusCode),
      [200, 200]
    );
    for (const response of responses) assertSetsSessionCookie(response);
    const sids = responses.map((response) => verifyToken(JSON.parse(response.body).token).sid);
    assert.notEqual(sids[0], sids[1]);
    // Both new sessions are live rows; the old one is marked once.
    assert.deepEqual(table.sessionIds().sort(), [sessionId, ...sids].sort());
    for (const sid of sids) assert.equal(table.session(sid).replaced_at, undefined);
    assert.ok(table.session(sessionId).replaced_at);
  });
});

test('two probes of one cookie at the same moment both stay signed in and neither clears the cookie', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    const waiting = meetAtMark(table, sessionId, 2);
    const responses = await Promise.all([cookieProbe(token), cookieProbe(token)]);
    assert.equal(waiting(), 2);
    for (const response of responses) {
      assert.equal(response.statusCode, 200);
      const body = JSON.parse(response.body);
      assert.equal(body.authenticated, true);
      // A cookie-sourced answer never carries the token in its body.
      assert.equal(body.token, undefined);
      assertSetsSessionCookie(response);
    }
    assert.equal(table.sessionIds().length, 3);
  });
});

test('a sign-out between the check and the replace wins: no session is issued', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    let signedOut = false;
    table.before = async (name, input) => {
      if (signedOut || name !== 'UpdateItemCommand' || input.Key.pk.S !== `session#${sessionId}`) return;
      signedOut = true;
      table.rows.delete(`session#${sessionId}|session`);
    };
    const response = await bearer('refresh_session', token);
    assertSignInAgain(response);
    assert.deepEqual(sessionCookieLines(response), []);
    assert.deepEqual(table.sessionIds(), []);
  });
});

test('a sign-out ends a replaced row at once, window or not', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    await bearer('refresh_session', token);
    const signOut = await authHandler(
      {
        httpMethod: 'POST',
        path: '/auth',
        headers: {
          authorization: `Bearer ${token}`,
          'x-librarian-contract-version': LIBRARIAN_CONTRACT_VERSION,
          origin: 'https://thingy.thingelstad.com'
        },
        body: JSON.stringify({ action: 'sign_out' })
      },
      { awsRequestId: 'refresh-sign-out' }
    );
    assert.equal(signOut.statusCode, 200);
    assert.equal(table.session(sessionId), undefined);
    assertSignInAgain(await bearer('refresh_session', token));
  });
});

test('a Dynamo failure marking the old row keeps the reader signed in', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    const failure = new Error('throttled');
    failure.name = 'ProvisionedThroughputExceededException';
    table.failSessionUpdates = failure;
    const response = await bearer('refresh_session', token);
    assert.equal(response.statusCode, 200);
    const newSid = verifyToken(JSON.parse(response.body).token).sid;
    // Fail open, as the row check does: the old row is left as it was.
    assert.deepEqual(table.sessionIds().sort(), [sessionId, newSid].sort());
    assert.equal(table.session(sessionId).replaced_at, undefined);
  });
});

test('a token from before session ids still refreshes, with no row to mark', async () => {
  await withTable(async (table) => {
    // No such token can be minted any more, so sign one by hand. The row
    // check has always let it through (it never had a row); the replace must
    // not read "nothing to mark" as an ended session and lock that reader out.
    const now = Math.floor(Date.now() / 1000);
    const token = signPayload({ sub: emailHash(READER), exp: now + 3600, iat: now });
    const response = await bearer('refresh_session', token);
    assert.equal(response.statusCode, 200);
    const newSid = verifyToken(JSON.parse(response.body).token).sid;
    assert.ok(newSid);
    assert.deepEqual(table.sessionIds(), [newSid]);
    const sessionWrites = table.calls.filter(
      (call) => call.name !== 'PutItemCommand' && call.input.Key?.pk.S.startsWith('session#')
    );
    assert.deepEqual(sessionWrites, []);
  });
});
