/**
 * Fixture: $env variables (NR secure credentials)
 * Site: fictitious authenticated app
 * Patterns: $env.KEY, By.id, sendKeys, click, waitForAndFindElement, assert.ok
 */

var assert = require('assert');

$browser.get('https://myapp.internal/login').then(function() {
  return $browser.findElement($driver.By.id('email')).then(function(emailField) {
    return emailField.sendKeys($env.APP_USER_EMAIL);
  });
}).then(function() {
  return $browser.findElement($driver.By.id('password')).then(function(pwField) {
    return pwField.sendKeys($env.APP_USER_PASSWORD);
  });
}).then(function() {
  return $browser.findElement($driver.By.css('button[type="submit"]')).then(function(btn) {
    return btn.click();
  });
}).then(function() {
  return $browser.waitForAndFindElement($driver.By.css('[data-testid="dashboard-header"]'), 10000).then(function(header) {
    return header.isDisplayed().then(function(visible) {
      assert.ok(visible, 'Dashboard header should be visible after login');
    });
  });
}).then(function() {
  return $browser.getCurrentUrl().then(function(url) {
    assert.ok(url.includes('/dashboard'), 'Should redirect to dashboard after login');
  });
});
