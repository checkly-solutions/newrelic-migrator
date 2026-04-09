/**
 * Fixture: PUT request (update resource)
 * Patterns: $http.put, json body, response.statusCode, body field assertions
 */

var assert = require('assert');

$http.put(
  'https://jsonplaceholder.typicode.com/posts/1',
  {
    json: {
      id: 1,
      title: 'Updated post title',
      body: 'Updated post body content',
      userId: 1
    }
  },
  function(err, response, body) {
    assert.equal(response.statusCode, 200, 'PUT should return 200 OK');
    assert.equal(body.json.id, 1, 'Response id should be 1');
    assert.equal(body.json.title, 'Updated post title', 'Title should be updated');
    assert.ok(body.json.userId, 'UserId should be present');
  }
);
