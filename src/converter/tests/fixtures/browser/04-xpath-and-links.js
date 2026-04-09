/**
 * Fixture: XPath selectors + link text + isDisplayed
 * Site: wikipedia.org
 * Patterns: By.xpath, By.linkText, By.partialLinkText, isDisplayed, assert.ok, assert.strictEqual
 */

var assert = require('assert');

$browser.get('https://www.wikipedia.org').then(function() {
  return $browser.findElement($driver.By.xpath('//input[@id="searchInput"]')).then(function(searchInput) {
    return searchInput.isDisplayed().then(function(visible) {
      assert.ok(visible, 'Search input should be visible');
      return searchInput.sendKeys('Playwright (software)');
    });
  });
}).then(function() {
  return $browser.findElement($driver.By.xpath('//button[@type="submit"]')).then(function(btn) {
    return btn.click();
  });
}).then(function() {
  return $browser.waitForAndFindElement($driver.By.xpath('//h1[@id="firstHeading"]'), 8000).then(function(heading) {
    return heading.getText().then(function(text) {
      assert.ok(text.toLowerCase().includes('playwright'), 'Heading should mention Playwright');
    });
  });
}).then(function() {
  return $browser.getCurrentUrl().then(function(url) {
    assert.ok(url.includes('wikipedia.org'), 'Should still be on Wikipedia');
  });
});
