// What Thingy tells a reader about their chats, their membership and their
// daily questions, held where the code could quietly break it.
import assert from 'node:assert/strict';
import test from 'node:test';
import { tokenEntitlements } from '../dist/shared/chat-context.mjs';
import { generateShareToken, sharedConversationTitle, shareRowKey } from '../dist/shared/share-store.mjs';
import { dynamodb } from '../dist/shared/aws-clients.mjs';
import { createSessionToken } from '../dist/shared/session.mjs';
import { handleUserConversations } from '../dist/auth/conversation-routes.mjs';

process.env.SESSION_SECRET ||= 'test-secret';

async function withTable(send, run) {
  const prior = { table: process.env.TABLE_NAME, send: dynamodb.send, secret: process.env.LIBRARIAN_RUNTIME_SECRET_ID };
  process.env.TABLE_NAME = 'thingy-test-table';
  delete process.env.LIBRARIAN_RUNTIME_SECRET_ID;
  dynamodb.send = send;
  try {
    return await run();
  } finally {
    dynamodb.send = prior.send;
    if (prior.table === undefined) delete process.env.TABLE_NAME;
    else process.env.TABLE_NAME = prior.table;
    if (prior.secret !== undefined) process.env.LIBRARIAN_RUNTIME_SECRET_ID = prior.secret;
  }
}

test('a membership counts until it was last verified for, not for the whole session', () => {
  const payload = { sub: 'x', entitlements: ['reader', 'supporting_member'], entitlements_verified_until: 1000 };
  assert.deepEqual(tokenEntitlements(payload, 999), ['reader', 'supporting_member']);
  assert.deepEqual(tokenEntitlements(payload, 1000), ['reader']);
  assert.deepEqual(tokenEntitlements({ sub: 'x', entitlements: ['supporting_member'] }, 1), ['reader']);
});

test('a shared page never takes its title from turns it does not show', () => {
  const messages = [
    { role: 'user', content: 'What does Jamie say about kubb?' },
    { role: 'assistant', content: 'Plenty.' }
  ];
  const upTo = '2026-12-24T10:00:00.000Z';
  const later = { title: 'A private worry', title_source: 'eval', last_message_at: '2026-12-24T11:00:00.000Z' };
  assert.equal(sharedConversationTitle(later, messages, upTo), 'What does Jamie say about kubb?');
  assert.equal(sharedConversationTitle({ ...later, last_message_at: upTo }, messages, upTo), 'A private worry');
  assert.equal(sharedConversationTitle({ ...later, title_source: 'user' }, messages, upTo), 'A private worry');
  assert.equal(sharedConversationTitle(later, [], upTo), 'A Thingy conversation');
});

test('of two shares at once, one link stands and both readers are given it', async () => {
  const { token } = createSessionToken('reader@example.com', 'sid');
  const winner = generateShareToken();
  const conversation = { pk: { S: 'p' }, sk: { S: 's' }, conversation_id: { S: 'conv-1' }, title: { S: 'T' } };
  const deleted = [];
  let put;
  let reads = 0;
  const response = await withTable(
    async (command) => {
      const name = command.constructor.name;
      const input = command.input;
      if (name === 'GetItemCommand' && String(input.Key.sk.S).startsWith('conversation#')) {
        reads += 1;
        return { Item: reads === 1 ? conversation : { ...conversation, share_token: { S: winner } } };
      }
      if (name === 'PutItemCommand') put = input.Item.pk.S;
      if (name === 'DeleteItemCommand') deleted.push(input.Key.pk.S);
      if (name === 'UpdateItemCommand' && /#share_token = :share_token/.test(input.UpdateExpression)) {
        assert.match(input.ConditionExpression, /attribute_not_exists\(#share_token\)/);
        throw Object.assign(new Error('condition'), { name: 'ConditionalCheckFailedException' });
      }
      return {};
    },
    () =>
      handleUserConversations(
        { headers: { authorization: `Bearer ${token}` } },
        { action: 'share', conversation_id: 'conv-1' },
        { entitlementsForSessionPayload: () => ['reader'] }
      )
  );
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(JSON.parse(response.body).share.token, winner);
  assert.deepEqual(deleted, [put]);
  assert.notEqual(put, shareRowKey(winner).pk.S);
});

test('a question our own error left unanswered is given back', async () => {
  const { handleStreamRequest } = await import('../dist/chat/runtime.mjs');
  const { makeServer } = await import('../dist/web/server.mjs');
  const prior = { preflight: process.env.LIBRARIAN_PREFLIGHT_ENABLED, key: process.env.ANTHROPIC_API_KEY };
  process.env.LIBRARIAN_PREFLIGHT_ENABLED = '0';
  delete process.env.ANTHROPIC_API_KEY;
  const { token } = createSessionToken('reader@example.com', 'sid');
  let count = 0;
  try {
    const text = await withTable(
      async (command) => {
        const { input } = command;
        const add = String(input.UpdateExpression || '').startsWith('ADD #count');
        if (add && String(input.Key.pk.S).startsWith('quota#chat#')) {
          count += Number((input.ExpressionAttributeValues[':one'] || input.ExpressionAttributeValues[':minusOne']).N);
          return { Attributes: { count: { N: String(count) } } };
        }
        return {};
      },
      async () => {
        const app = makeServer({ archive: handleStreamRequest }, 300);
        const answer = await app.request('/chat', {
          method: 'POST',
          headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
          body: JSON.stringify({ message: 'What does Jamie say about kubb?' })
        });
        return await answer.text();
      }
    );
    assert.match(text, /Reading your question/);
    assert.match(text, /couldn't put an answer together/);
    assert.equal(count, 0);
  } finally {
    if (prior.preflight === undefined) delete process.env.LIBRARIAN_PREFLIGHT_ENABLED;
    else process.env.LIBRARIAN_PREFLIGHT_ENABLED = prior.preflight;
    if (prior.key !== undefined) process.env.ANTHROPIC_API_KEY = prior.key;
  }
});
