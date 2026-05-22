/**
 * Fixture: `request` library POST with form-urlencoded body
 * Patterns: request(options, cb), options.method/url/headers/form, throw new Error
 */

var request = require('request');

var options = {
  method: 'POST',
  url: 'https://api.example.com/cmp-partner/token',
  headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
  form: {
    client_id: 'ci-sa--tyk-liveness-test',
    client_secret: 'secret-value',
    grant_type: 'client_credentials',
  },
};

request(options, function (error, response) {
  if (error) {
    throw new Error(error);
  }
  if (response.statusCode !== 200) {
    throw new Error('Failed to get token. Status Code:' + response.statusCode);
  }
});
