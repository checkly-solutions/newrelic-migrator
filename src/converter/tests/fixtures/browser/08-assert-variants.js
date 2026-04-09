/**
 * Fixture: All assert.* variants used in NR scripts
 * Site: httpstat.us (simple status pages)
 * Patterns: assert.equal, assert.strictEqual, assert.notEqual, assert.ok, assert.deepEqual, assert.match
 */

var assert = require('assert');

$browser.get('https://httpstat.us/200').then(function() {
  return $browser.getTitle().then(function(title) {
    // strictEqual variant
    assert.strictEqual(typeof title, 'string', 'Title should be a string');
    // ok variant
    assert.ok(title, 'Title should be truthy');
  });
}).then(function() {
  return $browser.findElement($driver.By.css('body')).then(function(body) {
    return body.getText().then(function(text) {
      // notEqual variant
      assert.notEqual(text, '', 'Body should not be empty');
      // ok with expression
      assert.ok(text.includes('200'), 'Body text should include status code 200');
    });
  });
}).then(function() {
  return $browser.getCurrentUrl().then(function(url) {
    // equal variant — NR often writes (expected, actual)
    assert.equal('https://httpstat.us/200', url, 'URL should match exactly');
  });
});
