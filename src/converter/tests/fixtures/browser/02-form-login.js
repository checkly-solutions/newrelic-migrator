/**
 * Fixture: Login form fill + submit + post-login assertion
 * Site: fictitious login page
 * Patterns: findElement, By.id, By.name, sendKeys, click, waitForAndFindElement, assert.equal
 */

var assert = require('assert');

$browser.get('https://practicetestautomation.com/practice-test-login/').then(function() {
  return $browser.findElement($driver.By.id('username')).then(function(usernameField) {
    return usernameField.sendKeys('student');
  });
}).then(function() {
  return $browser.findElement($driver.By.id('password')).then(function(passwordField) {
    return passwordField.sendKeys('Password123');
  });
}).then(function() {
  return $browser.findElement($driver.By.id('submit')).then(function(submitBtn) {
    return submitBtn.click();
  });
}).then(function() {
  return $browser.waitForAndFindElement($driver.By.css('.post-title'), 5000).then(function(title) {
    return title.getText().then(function(text) {
      assert.equal('Logged In Successfully', text, 'Login success message not found');
    });
  });
});
