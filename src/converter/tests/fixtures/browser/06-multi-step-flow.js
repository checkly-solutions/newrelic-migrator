/**
 * Fixture: Multi-step e-commerce flow
 * Site: automationexercise.com
 * Patterns: By.css, By.name, By.className, sendKeys, click, getText, getAttribute, assert.deepEqual
 */

var assert = require('assert');

// Step 1: homepage loads
$browser.get('https://automationexercise.com').then(function() {
  return $browser.findElement($driver.By.css('.logo')).then(function(logo) {
    return logo.isDisplayed().then(function(visible) {
      assert.ok(visible, 'Logo should be visible on homepage');
    });
  });

// Step 2: navigate to products
}).then(function() {
  return $browser.findElement($driver.By.css('a[href="/products"]')).then(function(link) {
    return link.click();
  });

// Step 3: verify products page URL
}).then(function() {
  return $browser.getCurrentUrl().then(function(url) {
    assert.ok(url.includes('/products'), 'Should be on products page');
  });

// Step 4: find first product and read its name
}).then(function() {
  return $browser.findElement($driver.By.css('.productinfo h2')).then(function(nameEl) {
    return nameEl.getText().then(function(name) {
      assert.ok(name.length > 0, 'Product name should not be empty');
    });
  });

// Step 5: search for a product
}).then(function() {
  return $browser.findElement($driver.By.id('search_product')).then(function(searchInput) {
    return searchInput.sendKeys('jeans');
  });
}).then(function() {
  return $browser.findElement($driver.By.id('submit_search')).then(function(btn) {
    return btn.click();
  });
}).then(function() {
  return $browser.waitForAndFindElement($driver.By.css('.productinfo h2'), 5000).then(function(result) {
    return result.getText().then(function(text) {
      assert.ok(text.length > 0, 'Search result should have a name');
    });
  });
});
