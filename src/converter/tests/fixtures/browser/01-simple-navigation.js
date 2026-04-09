/**
 * Fixture: Simple navigation + title + text assertion
 * Site: example.com
 * Patterns: $browser.get, findElement, By.css, getText, assert.equal, assert.ok
 */

var assert = require('assert');

$browser.get('https://example.com').then(function() {
  return $browser.getTitle().then(function(title) {
    assert.equal('Example Domain', title, 'Page title should be Example Domain');
  });
}).then(function() {
  return $browser.findElement($driver.By.css('h1')).then(function(el) {
    return el.getText().then(function(text) {
      assert.ok(text.length > 0, 'H1 should not be empty');
      assert.equal('Example Domain', text, 'H1 text mismatch');
    });
  });
}).then(function() {
  return $browser.getCurrentUrl().then(function(url) {
    assert.ok(url.includes('example.com'), 'URL should contain example.com');
  });
});
