import { GetItemCommand, UpdateItemCommand } from '@aws-sdk/client-dynamodb';
import { dynamodb } from './aws-clients.mjs';
import { logEvent } from './logging.mjs';

const RATE_LIMIT_WINDOW_SECONDS = 60 * 60;

function windowKey(identity: string, now: number, windowSeconds: number) {
  return `rate#${identity}#${Math.floor(now / windowSeconds)}`;
}

/** Counts one request in this window (an hour, unless the caller says) and answers whether it is within the limit. */
export async function checkRateLimit(
  identity: string,
  maxRequests = Number(process.env.RATE_LIMIT_MAX || '20'),
  windowSeconds = RATE_LIMIT_WINDOW_SECONDS
) {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) return true;
  const now = Math.floor(Date.now() / 1000);
  const key = windowKey(identity, now, windowSeconds);
  const response = await dynamodb.send(
    new UpdateItemCommand({
      TableName: tableName,
      Key: { pk: { S: key }, sk: { S: 'rate' } },
      UpdateExpression: 'ADD #count :one SET #ttl = :ttl',
      ExpressionAttributeNames: { '#count': 'count', '#ttl': 'ttl' },
      ExpressionAttributeValues: {
        ':one': { N: '1' },
        ':ttl': { N: String(now + windowSeconds * 2) }
      },
      ReturnValues: 'UPDATED_NEW'
    })
  );
  const count = Number(response.Attributes?.count?.N || '0');
  logEvent('info', 'rate_limit_checked', {
    identity_hash: identity,
    count,
    limit: maxRequests,
    allowed: count <= maxRequests
  });
  return count <= maxRequests;
}

/** Whether this window already holds `maxRequests`. Counts nothing. */
export async function atRateLimit(identity: string, maxRequests: number, windowSeconds = RATE_LIMIT_WINDOW_SECONDS) {
  const tableName = process.env.TABLE_NAME;
  if (!tableName) return false;
  const now = Math.floor(Date.now() / 1000);
  const response = await dynamodb.send(
    new GetItemCommand({
      TableName: tableName,
      Key: { pk: { S: windowKey(identity, now, windowSeconds) }, sk: { S: 'rate' } },
      ConsistentRead: true
    })
  );
  return Number(response.Item?.count?.N || '0') >= maxRequests;
}
