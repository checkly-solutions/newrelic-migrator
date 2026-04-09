/**
 * Fixture: Deep .then() nesting — 4 levels
 * Site: books.toscrape.com
 * Patterns: deep nesting, By.css, getAttribute, assert.ok, assert.notEqual
 */

var assert = require('assert');

$browser.get('https://books.toscrape.com').then(function() {
  return $browser.findElement($driver.By.css('.product_pod h3 a')).then(function(firstBook) {
    return firstBook.getAttribute('title').then(function(bookTitle) {
      assert.ok(bookTitle, 'First book should have a title');
      assert.notEqual(bookTitle, '', 'Book title should not be empty');

      return firstBook.getAttribute('href').then(function(bookHref) {
        assert.ok(bookHref.length > 0, 'Book link should not be empty');
      });
    });
  });
}).then(function() {
  return $browser.findElement($driver.By.css('.product_pod .price_color')).then(function(priceEl) {
    return priceEl.getText().then(function(price) {
      assert.ok(price.startsWith('£'), 'Price should start with £ symbol');
    });
  });
});
