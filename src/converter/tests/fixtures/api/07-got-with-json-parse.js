/**
 * Fixture: got() returning text body that is then JSON.parse'd
 * Patterns: got(url) without responseType, JSON.parse(response.body),
 *           nested member access on parsed data, assert.equal, assert.ok
 */

const got = require('got');
const assert = require('assert').strict;

async function fetchDiskInfo() {
  const url = 'https://example.com/renderer/api/v1/cache';
  const response = await got(url);

  assert.equal(response.statusCode, 200, 'Expected 200 OK');

  const data = JSON.parse(response.body);
  const disk_used = data.metadata['disk-used'];
  assert.ok(disk_used < 858993459200, 'disk_used above 800Gb');
}

fetchDiskInfo();
