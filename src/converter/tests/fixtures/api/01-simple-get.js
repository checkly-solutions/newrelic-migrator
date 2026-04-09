/**
 * Fixture: Simple GET request + status + body assertion
 * Patterns: $http.get, response.statusCode, body, assert.equal, assert.ok
 */

var assert = require('assert');

$http.get('https://jsonplaceholder.typicode.com/todos/1',
  function(err, response, body) {
    assert.equal(response.statusCode, 200, 'Expected 200 OK');
    var parsed = JSON.parse(body);
    assert.equal(parsed.id, 1, 'Should return todo with id 1');
    assert.ok(parsed.title, 'Todo should have a title');
    assert.strictEqual(typeof parsed.completed, 'boolean', 'completed should be boolean');
  }
);
