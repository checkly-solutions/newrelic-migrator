/**
 * Fixture: executeScript + sleep (common NR patterns)
 * Site: github.com
 * Patterns: executeScript, sleep, By.css, getAttribute, assert.equal, assert.ok
 */

var assert = require('assert');

$browser.get('https://github.com').then(function() {
  // Verify page loaded via JS execution
  return $browser.executeScript('return document.readyState').then(function(state) {
    assert.equal(state, 'complete', 'Page should be fully loaded');
  });
}).then(function() {
  // Scroll to bottom via JS
  return $browser.executeScript('window.scrollTo(0, document.body.scrollHeight)');
}).then(function() {
  // Brief pause after scroll (NR-style sleep)
  return $browser.sleep(1000);
}).then(function() {
  return $browser.findElement($driver.By.css('a[href="/signup"]')).then(function(signupLink) {
    return signupLink.isDisplayed().then(function(visible) {
      assert.ok(visible, 'Sign up link should be visible');
    });
  });
}).then(function() {
  return $browser.executeScript('return document.title').then(function(title) {
    assert.ok(title.length > 0, 'Page title from JS should not be empty');
  });
});
