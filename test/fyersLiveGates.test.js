'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

test('FYERS live gates report missing settings without exposing secrets', () => {
  const keys = ['FYERS_LIVE_ORDERS_ENABLED', 'FYERS_LIVE_CONFIRMATION', 'FYERS_LIVE_ARM_KEY',
    'FYERS_GOLDM_PRICE_MULTIPLIER', 'FYERS_APP_ID', 'FYERS_ACCESS_TOKEN'];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    for (const key of keys) delete process.env[key];
    const api = require('../src/fyersApi');
    assert.equal(api.status().liveOrdersEnabled, false);
    process.env.FYERS_LIVE_ORDERS_ENABLED = 'true';
    process.env.FYERS_LIVE_CONFIRMATION = 'true';
    process.env.FYERS_LIVE_ARM_KEY = 'private-test-key';
    process.env.FYERS_APP_ID = 'test-app';
    process.env.FYERS_ACCESS_TOKEN = 'private-test-token';
    process.env.FYERS_GOLDM_PRICE_MULTIPLIER = 'Infinity';
    assert.equal(api.status().liveOrdersEnabled, false);
    process.env.FYERS_GOLDM_PRICE_MULTIPLIER = '10';
    const status = api.status();
    assert.equal(status.liveOrdersEnabled, true);
    assert.doesNotMatch(JSON.stringify(status), /private-test-key|private-test-token/);
    process.env.FYERS_LIVE_CONFIRMATION = 'false';
    assert.equal(api.status().liveGates.confirmationFlag, false);
    assert.equal(api.status().liveOrdersEnabled, false);
  } finally {
    for (const key of keys) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});
