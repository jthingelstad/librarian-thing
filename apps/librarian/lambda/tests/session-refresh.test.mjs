import assert from 'node:assert/strict';
import test from 'node:test';
import { createSessionToken, emailHash, signPayload, verifyToken } from '../dist/shared/session.mjs';
import { handler as authHandler } from '../dist/auth/handler.mjs';
import { dynamodb } from '../dist/shared/aws-clients.mjs';
import { LIBRARIAN_CONTRACT_VERSION } from '../dist/shared/librarian-contract.mjs';

// A refresh ends the session row it replaces. These tests call the real auth
// route against an in-memory table that honours the one condition the route
// relies on (a delete that requires the row to exist), so the race is decided
// the way DynamoDB decides it.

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
    failDeletes: null,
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
      if (name === 'UpdateItemCommand') return { Attributes: { count: { N: '1' } } };
      if (name === 'GetItemCommand') return { Item: rows.get(keyOf(input.Key)) };
      if (name === 'PutItemCommand') {
        rows.set(keyOf(input.Item), input.Item);
        return {};
      }
      if (name === 'DeleteItemCommand') {
        if (table.failDeletes) throw table.failDeletes;
        const key = keyOf(input.Key);
        if (input.ConditionExpression) {
          assert.equal(input.ConditionExpression, 'attribute_exists(pk)');
          if (!rows.has(key)) throw conditionalCheckFailed();
        }
        rows.delete(key);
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

function setCookies(response) {
  return [response.headers?.['Set-Cookie'], response.headers?.['set-cookie'], ...(response.cookies || [])]
    .flat()
    .filter(Boolean)
    .join('\n');
}

function assertSignInAgain(response) {
  assert.equal(response.statusCode, 401);
  assert.deepEqual(JSON.parse(response.body), { error: 'Sign in again to continue.' });
}

test('a refresh ends the session row it replaces', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    const response = await bearer('refresh_session', token);
    assert.equal(response.statusCode, 200);
    const body = JSON.parse(response.body);
    assert.equal(body.status, 'refreshed');
    const newSid = verifyToken(body.token).sid;
    assert.notEqual(newSid, sessionId);
    assert.deepEqual(table.sessionIds(), [newSid]);
  });
});

test('the replaced token refreshes nothing: the answer an ended session gets', async () => {
  await withTable(async (table) => {
    const { token } = signIn(table);
    const first = await bearer('refresh_session', token);
    const newSid = verifyToken(JSON.parse(first.body).token).sid;

    // What a session that never had a row (signed out, expired) gets today.
    const { token: signedOutToken } = createSessionToken(READER);
    const signedOut = await bearer('refresh_session', signedOutToken);
    assertSignInAgain(signedOut);

    const again = await bearer('refresh_session', token);
    assertSignInAgain(again);
    assert.equal(again.body, signedOut.body);
    assert.equal(setCookies(again), '');
    // The live session is untouched and no new row appeared.
    assert.deepEqual(table.sessionIds(), [newSid]);

    // The web client's probe with the replaced token: a calm signed-out 200.
    const probe = await cookieProbe(token);
    assert.equal(probe.statusCode, 200);
    assert.deepEqual(JSON.parse(probe.body), { authenticated: false });
    assert.match(setCookies(probe), /__Host-thingy_session=;/);
    assert.deepEqual(table.sessionIds(), [newSid]);
  });
});

test('the new token from a refresh refreshes in turn', async () => {
  await withTable(async (table) => {
    const { token } = signIn(table);
    const first = JSON.parse((await bearer('refresh_session', token)).body);
    const second = await bearer('refresh_session', first.token);
    assert.equal(second.statusCode, 200);
    assert.deepEqual(table.sessionIds(), [verifyToken(JSON.parse(second.body).token).sid]);
  });
});

test('two refreshes of one token at the same moment leave exactly one winner', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    // Hold both requests after they have each seen the old row as active and
    // written a new row, so both reach the conditional delete together.
    let waiting = 0;
    let release;
    const bothReady = new Promise((resolve) => (release = resolve));
    table.before = async (name, input) => {
      if (name !== 'DeleteItemCommand' || input.Key.pk.S !== `session#${sessionId}`) return;
      waiting += 1;
      if (waiting === 2) release();
      await bothReady;
    };
    const responses = await Promise.all([bearer('refresh_session', token), bearer('refresh_session', token)]);
    assert.equal(waiting, 2);
    const winners = responses.filter((response) => response.statusCode === 200);
    const losers = responses.filter((response) => response.statusCode !== 200);
    assert.equal(winners.length, 1);
    assert.equal(losers.length, 1);
    assertSignInAgain(losers[0]);
    // One session row is left, and it is the winner's.
    assert.deepEqual(table.sessionIds(), [verifyToken(JSON.parse(winners[0].body).token).sid]);
  });
});

test('two probes of one cookie at the same moment: one stays signed in, one is told signed out', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    let waiting = 0;
    let release;
    const bothReady = new Promise((resolve) => (release = resolve));
    table.before = async (name, input) => {
      if (name !== 'DeleteItemCommand' || input.Key.pk.S !== `session#${sessionId}`) return;
      waiting += 1;
      if (waiting === 2) release();
      await bothReady;
    };
    const responses = await Promise.all([cookieProbe(token), cookieProbe(token)]);
    assert.deepEqual(
      responses.map((response) => response.statusCode),
      [200, 200]
    );
    const bodies = responses.map((response) => JSON.parse(response.body));
    assert.equal(bodies.filter((body) => body.authenticated === true).length, 1);
    const loser = bodies.find((body) => body.authenticated !== true);
    assert.deepEqual(loser, { authenticated: false });
    assert.equal(table.sessionIds().length, 1);
  });
});

test('a sign-out between the check and the replace wins: no session is issued', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    let signedOut = false;
    table.before = async (name, input) => {
      if (signedOut || name !== 'DeleteItemCommand' || !input.ConditionExpression) return;
      signedOut = true;
      table.rows.delete(`session#${sessionId}|session`);
    };
    assertSignInAgain(await bearer('refresh_session', token));
    assert.deepEqual(table.sessionIds(), []);
  });
});

test('a Dynamo failure ending the old row keeps the reader signed in', async () => {
  await withTable(async (table) => {
    const { sessionId, token } = signIn(table);
    const failure = new Error('throttled');
    failure.name = 'ProvisionedThroughputExceededException';
    table.failDeletes = failure;
    const response = await bearer('refresh_session', token);
    assert.equal(response.statusCode, 200);
    const newSid = verifyToken(JSON.parse(response.body).token).sid;
    // Fail open, as the row check does: the old row lives until it expires.
    assert.deepEqual(table.sessionIds().sort(), [sessionId, newSid].sort());
  });
});

test('a token from before session ids still refreshes, with no row to end', async () => {
  await withTable(async (table) => {
    // No such token can be minted any more, so sign one by hand. The row
    // check has always let it through (it never had a row); the replace must
    // not read "nothing to end" as a lost race and lock that reader out.
    const now = Math.floor(Date.now() / 1000);
    const token = signPayload({ sub: emailHash(READER), exp: now + 3600, iat: now });
    const response = await bearer('refresh_session', token);
    assert.equal(response.statusCode, 200);
    const newSid = verifyToken(JSON.parse(response.body).token).sid;
    assert.ok(newSid);
    assert.deepEqual(table.sessionIds(), [newSid]);
    assert.equal(table.calls.filter((call) => call.name === 'DeleteItemCommand').length, 0);
  });
});
