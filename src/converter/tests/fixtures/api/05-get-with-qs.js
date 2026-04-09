/**
 * Fixture: GET with query string parameters (qs option)
 * Patterns: qs option, response.statusCode, JSON body assertions
 */

var assert = require('assert');

$http.get(
  'https://httpbin.org/get',
  {
    qs: {
      env: 'production',
      region: 'eu-west-1',
      debug: 'false'
    },
    headers: {
      'Accept': 'application/json'
    }
  },
  function(err, response, body) {
    assert.equal(response.statusCode, 200, 'Expected 200 OK');

    var data = JSON.parse(body);
    assert.equal(data.args.env, 'production', 'env param should be production');
    assert.equal(data.args.region, 'eu-west-1', 'region param should match');
    assert.ok(data.url, 'Response should include the request URL');
  }
);
