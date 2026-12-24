import assert from 'node:assert/strict';
import test from 'node:test';
import { handler as authHandler } from '../dist/auth/handler.mjs';
import { dynamodb } from '../dist/shared/aws-clients.mjs';
import { magicCodeHash } from '../dist/shared/magic-link.mjs';
import { MAGIC_CODE_MAX_ATTEMPTS, verifyPendingCode } from '../dist/shared/magic-login.mjs';
import { emailHash } from '../dist/shared/session.mjs';
import {
  SIGNIN_LIMITS,
  limitAddress,
  network,
  signinMailLimit,
  signinNetworkAllowed
} from '../dist/shared/signin-limits.mjs';

// The one sign-in standard (Jamie, 2026-12-24), the same numbers in every
// product that emails a code. The counters run against an in-memory table.

const from = (ip) => ({ headers: { 'x-forwarded-for': ip } });
const READER = 'reader@example.com';

async function withTable(run) {
  const prior = { send: dynamodb.send, env: { ...process.env }, fetch: globalThis.fetch };
  const rows = new Map();
  const keyOf = (key) => `${key.pk.S}|${key.sk.S}`;
  dynamodb.send = async (command) => {
    const { input } = command;
    const name = command.constructor.name;
    if (name === 'GetItemCommand') return { Item: rows.get(keyOf(input.Key)) };
    if (name === 'PutItemCommand') {
      rows.set(keyOf(input.Item), input.Item);
      return {};
    }
    if (name === 'DeleteItemCommand') {
      rows.delete(keyOf(input.Key));
      return {};
    }
    assert.equal(name, 'UpdateItemCommand');
    const field = Object.values(input.ExpressionAttributeNames)[0];
    const row = rows.get(keyOf(input.Key)) || { ...input.Key };
    if (input.ConditionExpression && !rows.has(keyOf(input.Key))) throw new Error('ConditionalCheckFailedException');
    row[field] = { N: String(Number(row[field]?.N || 0) + 1) };
    rows.set(keyOf(input.Key), row);
    return { Attributes: row };
  };
  Object.assign(process.env, { TABLE_NAME: 'thingy-test-table', SESSION_SECRET: 'test-secret' });
  for (const name of ['LIBRARIAN_RUNTIME_SECRET_ID', 'TURNSTILE_SECRET_KEY', 'TURNSTILE_MODE', 'TURNSTILE_MODE_THINGY'])
    delete process.env[name];
  try {
    await run(rows);
  } finally {
    dynamodb.send = prior.send;
    globalThis.fetch = prior.fetch;
    for (const name of Object.keys(process.env)) if (!(name in prior.env)) delete process.env[name];
    Object.assign(process.env, prior.env);
  }
}

function pending(rows, code, email = READER) {
  const now = Math.floor(Date.now() / 1000);
  rows.set(`magiccode#${emailHash(email)}|magiccode`, {
    code_hash: { S: magicCodeHash(code) },
    token_hash: { S: 'no-such-row' },
    attempts: { N: '0' },
    expires_at: { N: String(now + 900) }
  });
}

test('the numbers are the standard Jamie approved', () => {
  assert.deepEqual(SIGNIN_LIMITS, {
    place: 5,
    address: 20,
    network: 20,
    newAddresses: 200,
    wrongPerPlace: 20,
    wrongPerAddress: 100
  });
  assert.equal(MAGIC_CODE_MAX_ATTEMPTS, 5);
});

test('a network is an IPv4 address or an IPv6 /64; a +tag and Gmail dots are one inbox', () => {
  assert.equal(network('192.0.2.7'), '192.0.2.7');
  assert.equal(network('2001:db8:0:12::9'), network('2001:0DB8:0000:0012:ffff:1:2:3'));
  assert.notEqual(network('2001:db8:0:12::9'), network('2001:db8:0:13::9'));
  assert.equal(network('::1'), '0:0:0:0::/64');
  assert.equal(limitAddress('Ada+a@Example.com'), 'ada@example.com');
  assert.equal(limitAddress('a.da@example.com'), 'a.da@example.com');
  assert.equal(limitAddress('a.d.a+x@googlemail.com'), 'ada@gmail.com');
});

test('an address gets five emails an hour from one network and twenty in all', async () => {
  await withTable(async () => {
    for (let net = 1; net <= 4; net++) {
      for (let i = 0; i < 5; i++) assert.equal(await signinMailLimit(READER, from(`192.0.2.${net}`), false), '');
      assert.equal(await signinMailLimit('reader+x@example.com', from(`192.0.2.${net}`), false), 'place');
    }
    assert.equal(await signinMailLimit(READER, from('192.0.2.5'), false), 'address');
    assert.equal(await signinMailLimit('other@example.com', from('192.0.2.5'), false), '');
  });
});

test('one network asks for twenty; new addresses share 200 and a returning reader is never held by it', async () => {
  await withTable(async () => {
    for (let i = 0; i < 20; i++) assert.equal(await signinNetworkAllowed(from(`2001:db8:0:1::${i}`)), true);
    assert.equal(await signinNetworkAllowed(from('2001:db8:0:1::ffff')), false);
    assert.equal(await signinNetworkAllowed(from('2001:db8:0:2::1')), true);
    for (let i = 0; i < 200; i++)
      assert.equal(await signinMailLimit(`new${i}@example.com`, from(`198.51.100.${i}`), true), '');
    assert.equal(await signinMailLimit('late@example.com', from('203.0.113.1'), true), 'new');
    assert.equal(await signinMailLimit('known@example.com', from('203.0.113.1'), false), '');
  });
});

test('wrong codes stop at 20 a day from one network and 100 from everywhere, right code or not', async () => {
  await withTable(async (rows) => {
    const wrongFrom = async (ip) => {
      for (let round = 0; round < 4; round++) {
        pending(rows, '123456');
        for (let i = 0; i < 5; i++)
          assert.equal((await verifyPendingCode(READER, '000000', from(ip))).status, 'code_invalid');
      }
    };
    await wrongFrom('192.0.2.1');
    pending(rows, '123456');
    assert.equal((await verifyPendingCode(READER, '123456', from('192.0.2.1'))).status, 'rate_limited');
    // A right code from elsewhere is still looked at (its magic row is not in this table).
    assert.equal((await verifyPendingCode(READER, '123456', from('192.0.2.2'))).status, 'link_invalid');
    for (let net = 2; net <= 5; net++) await wrongFrom(`192.0.2.${net}`);
    pending(rows, '123456');
    assert.equal((await verifyPendingCode(READER, '123456', from('192.0.2.6'))).status, 'rate_limited');
  });
});

test('Thingy’s sign-in counts the network before anyone is looked up, and a refused token counts nothing', async () => {
  await withTable(async (rows) => {
    let lookups = 0;
    process.env.BUTTONDOWN_API_KEY = 'test-key';
    globalThis.fetch = async () => {
      lookups += 1;
      return new Response(JSON.stringify({ detail: 'Not found' }), { status: 404 });
    };
    const ask = async (i) => {
      const response = await authHandler(
        {
          httpMethod: 'POST',
          path: '/auth',
          headers: { 'content-type': 'application/json', 'x-forwarded-for': '192.0.2.9' },
          body: JSON.stringify({ action: 'check', source: 'thingy', email: `r${i}@example.com` })
        },
        { awsRequestId: 'signin-limits-test' }
      );
      return { status: response.statusCode, body: JSON.parse(response.body) };
    };
    const refused = await ask(0);
    assert.equal(refused.status, 403, 'Thingy enforces: no token, no email');
    assert.equal(refused.body.status, 'turnstile_failed');
    assert.equal([...rows.keys()].some((key) => key.startsWith('rate#signin#')), false);
    // Cloudflare's part is tested in turnstile.test.mjs; here the limits are.
    process.env.TURNSTILE_MODE_THINGY = 'observe';
    lookups = 0;
    for (let i = 0; i < 20; i++) assert.equal((await ask(i)).body.status, 'not_found');
    const over = await ask(20);
    assert.equal(over.status, 429);
    assert.match(over.body.error, /Too many sign-in emails/);
    assert.equal(lookups, 20);
  });
});
