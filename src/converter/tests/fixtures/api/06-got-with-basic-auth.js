/**
 * Fixture: Promise-based got() call with HTTP Basic auth + responseType json
 * Patterns: got(url, opts), username/password → Authorization header,
 *           response.body (object access), assert.equal, assert.ok inside async fn
 */

const got = require('got');
const assert = require('assert').strict;

async function fetchQueueInfo() {
  try {
    const url = 'http://example.com:15672/api/queues/%2FLIVE/LowPriority';
    const response = await got(url, {
      username: 'Developer',
      password: 'PA55word!!',
      headers: { 'Content-Type': 'application/json' },
      responseType: 'json',
    });

    assert.equal(response.statusCode, 200, 'Expected HTTP status code 200');

    const data = response.body;
    const messages_ready = data.messages_ready;
    assert.ok(messages_ready <= 300, 'messages_ready is above 300');
  } catch (error) {
    throw error;
  }
}

fetchQueueInfo();
