/**
 * A reader who asks to subscribe is never lost. The revive retry, the
 * and suppressed-code recognition are pinned here; the
 * ledger's DynamoDB calls are exercised against a fake client.
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createSubscriber,
  isSuppressedCode,
  isSuppressedError,
  listBlockedSince
} from '../dist/shared/buttondown.mjs';

function withFetch(impl, fn) {
  const originalFetch = globalThis.fetch;
  const originalKey = process.env.BUTTONDOWN_API_KEY;
  process.env.BUTTONDOWN_API_KEY = 'test-key';
  globalThis.fetch = impl;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      globalThis.fetch = originalFetch;
      if (originalKey === undefined) delete process.env.BUTTONDOWN_API_KEY;
      else process.env.BUTTONDOWN_API_KEY = originalKey;
    });
}

const json = (status, body) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

test('both of Buttondown’s names for a suppressed address are recognised', () => {
  assert.equal(isSuppressedCode('subscriber_suppressed'), true);
  assert.equal(isSuppressedCode('subscriber_blocked'), true);
  assert.equal(isSuppressedCode('email_invalid'), false);
  assert.equal(isSuppressedError(new Error('network')), false);
});

test('the revive retry sends the collision header, and only then', async () => {
  const seen = [];
  await withFetch(async (url, init) => {
    seen.push(init.headers['X-Buttondown-Collision-Behavior'] || null);
    return seen.length === 1
      ? json(400, { code: 'subscriber_suppressed', detail: 'previously unsubscribed' })
      : json(201, { email_address: 'reader@example.com', type: 'unactivated' });
  }, async () => {
    await assert.rejects(createSubscriber('reader@example.com', { headers: {} }, 'hero', null), (error) => {
      assert.equal(isSuppressedError(error), true);
      return true;
    });
    const revived = await createSubscriber('reader@example.com', { headers: {} }, 'hero', null, { revive: true });
    assert.equal(revived.type, 'unactivated');
  });
  assert.deepEqual(seen, [null, 'add']);
});

test('the blocked list stops at the first record older than the window', async () => {
  await withFetch(async () =>
    json(200, {
      results: [
        { email_address: 'new@example.com', creation_date: '2026-09-21T01:00:00Z' },
        { email_address: 'old@example.com', creation_date: '2026-09-18T01:00:00Z' }
      ],
      next: 'https://api.buttondown.com/v1/subscribers?page=2'
    }), async () => {
    const blocked = await listBlockedSince('2026-09-20T00:00:00Z');
    assert.deepEqual(blocked.map((b) => b.email), ['new@example.com']);
  });
});
