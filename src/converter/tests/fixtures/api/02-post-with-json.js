/**
 * Fixture: POST with JSON body + response body assertions
 * Patterns: $http.post, json option, response.statusCode, body.json.*, assert.equal, assert.deepEqual
 */

var assert = require('assert');

$http.post(
  'https://httpbin.org/post',
  {
    json: {
      service: 'checkout',
      version: '2.1.0',
      items: [{ id: 42, qty: 3 }]
    }
  },
  function(err, response, body) {
    assert.equal(response.statusCode, 200, 'Expected a 200 OK response');

    var service = body.json.service;
    assert.equal(service, 'checkout', 'Service name should match');

    var version = body.json.version;
    assert.equal(version, '2.1.0', 'Version should match');

    assert.ok(Array.isArray(body.json.items), 'Items should be an array');
    assert.equal(body.json.items[0].id, 42, 'First item id should be 42');
  }
);
