/**
 * Fixture: top-level var declarations + helper function preceding $http.get
 * Patterns: var const used inside callback, helper function called from callback,
 *           assert.match, bare assert(cond, msg)
 */

var assert = require('assert');

var healthCheckUrl = 'https://svn.example.com/health';
var statusRegex = /^OK|WARNING$/;

function logBody(body) {
  console.log('Body:', body);
}

$http.get(healthCheckUrl, function (err, response, body) {
  if (err) return;
  logBody(body);
  assert.strictEqual(response.statusCode, 200, 'Expected 200');
  var parsed = JSON.parse(body);
  assert.match(parsed.status, statusRegex, 'status should match regex');
  assert(parsed.uptime > 0, 'uptime must be positive');
});
