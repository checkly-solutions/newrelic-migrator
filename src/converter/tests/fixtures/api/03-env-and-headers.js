/**
 * Fixture: GET with custom headers + $env credentials
 * Patterns: $env.KEY, headers option, response.statusCode, body parsing, assert.*
 */

var assert = require('assert');

$http.get(
  'https://api.mycompany.com/v1/health',
  {
    headers: {
      'Authorization': 'Bearer ' + $env.API_TOKEN,
      'X-App-Version': '3.0.0',
      'Accept': 'application/json'
    },
    timeout: 15000
  },
  function(err, response, body) {
    assert.equal(response.statusCode, 200, 'Health endpoint should return 200');

    var data = JSON.parse(body);
    assert.equal(data.status, 'ok', 'Service status should be ok');
    assert.ok(data.version, 'Response should include a version field');
    assert.notEqual(data.uptime, 0, 'Uptime should not be zero');
  }
);
