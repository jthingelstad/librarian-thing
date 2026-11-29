// A pending authorization is written before anyone has verified an email, so
// it has no subscriber yet. DynamoDB refuses an empty string for an attribute
// that keys an index: on 2026-08-29 the row carried `subscriber_hash: ''`, the
// put failed with a ValidationException naming SubscriberHashIndex, and
// GET /authorize answered 500 (issue #59; fixed that morning by leaving the
// attribute out). These tests hold the row to that, for every index the
// table's stack defines.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { dynamodb } from '../dist/shared/aws-clients.mjs';
import { createPendingAuthorization, updatePending } from '../dist/shared/oauth-store.mjs';

process.env.TABLE_NAME = 'test-table';

// The attributes that key the table's indexes, read from the stack so an index
// added later is held to the same rule. `pk` and `sk` key the table itself.
function indexKeyAttributes() {
  const template = readFileSync(new URL('../../infra/cloudformation.yaml', import.meta.url), 'utf8');
  const start = template.indexOf('GlobalSecondaryIndexes:');
  assert.notEqual(start, -1, 'the stack defines the table indexes');
  const end = template.indexOf('TimeToLiveSpecification:', start);
  assert.notEqual(end, -1, 'the index list ends where the table TTL begins');
  const names = [...template.slice(start, end).matchAll(/AttributeName:\s*(\w+)/g)].map((match) => match[1]);
  return [...new Set(names)].filter((name) => name !== 'pk' && name !== 'sk');
}

async function sent(run) {
  const original = dynamodb.send;
  const commands = [];
  dynamodb.send = async (command) => {
    commands.push(command);
    return {};
  };
  try {
    const result = await run();
    return { commands, result };
  } finally {
    dynamodb.send = original;
  }
}

test('the stack names the index keys the pending row must leave out', () => {
  const keys = indexKeyAttributes();
  assert.ok(keys.includes('subscriber_hash'), 'SubscriberHashIndex is keyed by subscriber_hash');
  assert.ok(keys.includes('email_hash'), 'EmailHashIndex is keyed by email_hash');
});

test('a new pending authorization carries no index key, least of all an empty one', async () => {
  const { commands, result } = await sent(() =>
    createPendingAuthorization({
      clientId: 'ExampleClientIdAbCdEfGhIj',
      redirectUri: 'https://client.example/callback',
      scope: 'archive:read',
      state: 'state-value',
      codeChallenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
    })
  );
  assert.equal(commands.length, 1);
  assert.equal(commands[0].constructor.name, 'PutItemCommand');
  const item = commands[0].input.Item;
  assert.equal(item.pk.S, `oauthpending#${result.id}`);
  assert.equal(item.pending_status.S, 'awaiting_email');
  for (const key of indexKeyAttributes()) {
    assert.equal(key in item, false, `${key} keys an index and stays absent until it has a value`);
  }
  // Nobody is signed in yet, and the caller is told so without a stored blank.
  assert.equal(result.subscriberHash, '');
  assert.equal(result.email, '');
});

test('the email step moves the pending row on without writing an index key', async () => {
  const { commands } = await sent(() =>
    updatePending('PendingIdForTests', { email: 'reader@example.com', status: 'awaiting_code' })
  );
  assert.equal(commands.length, 1);
  assert.equal(commands[0].constructor.name, 'UpdateItemCommand');
  const input = commands[0].input;
  const written = Object.values(input.ExpressionAttributeNames);
  for (const key of indexKeyAttributes()) {
    assert.equal(written.includes(key), false, `${key} is not written before the code is verified`);
  }
  assert.equal(input.ExpressionAttributeValues[':email'].S, 'reader@example.com');
});

test('the verified step writes the subscriber hash it was given', async () => {
  const hash = 'c'.repeat(64);
  const { commands } = await sent(() =>
    updatePending('PendingIdForTests', { subscriberHash: hash, entitlements: ['reader'], status: 'verified' })
  );
  const input = commands[0].input;
  assert.equal(input.ExpressionAttributeNames['#subscriber_hash'], 'subscriber_hash');
  assert.equal(input.ExpressionAttributeValues[':subscriber_hash'].S, hash);
});
