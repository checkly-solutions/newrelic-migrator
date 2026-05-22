/**
 * Fixture: $http.get where body is consumed as a string (toLowerCase / includes)
 * Patterns: body.toLowerCase(), body.includes(), body.trim().startsWith()
 *           — converter should use response.text() not .json()
 */

var assert = require('assert');

$http.get('https://api.example.com/health', function (err, response, body) {
  if (err) throw err;
  console.log('Body:', body);
  assert.strictEqual(response.statusCode, 200, 'Expected 200 OK');
  assert.strictEqual(body.toLowerCase().includes('up'), true, 'Expected body to contain "up"');
  assert.strictEqual(body.trim().startsWith('0.0.1-'), true, 'Unexpected API response');
});
