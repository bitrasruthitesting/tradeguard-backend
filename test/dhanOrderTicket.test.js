'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
// Keep ticket validation tests independent of MongoDB and broker credentials.
for (const name of ['dhanLive', 'paperTrading']) {
  const filename = require.resolve(`../src/${name}`);
  require.cache[filename] = { id: filename, filename, loaded: true, exports: name === 'dhanLive'
    ? { liveEnabled: () => false, keyMatches: () => false, orderWindow: () => ({ open: false }), exclusiveOrderAction: action => action() }
    : { isEntryCutoffReached: () => false } };
}
const ticket = require('../src/dhanOrderTicket');

test('Super Order prices must match the contract tick and BUY direction', () => {
  assert.doesNotThrow(() => ticket.validatePrices(100.5, 120, 90, 0.5));
  assert.throws(() => ticket.validatePrices(100.25, 120, 90, 0.5), /tick/);
  assert.throws(() => ticket.validatePrices(100, 95, 90, 0.5), /TP above/);
  assert.throws(() => ticket.validatePrices(100, 120, 105, 0.5), /SL must/);
  assert.throws(() => ticket.validatePrices(NaN, 120, 90, 0.5), /tick/);
});

test('review builds a GOLDM ticket without submitting an order', async t => {
  const live = require('../src/dhanLive');
  const dhan = require('../src/dhanApi');
  const master = require('../src/dhanInstrumentMaster');
  t.mock.method(live, 'liveEnabled', () => true);
  t.mock.method(live, 'keyMatches', () => true);
  t.mock.method(live, 'orderWindow', () => ({ open: true }));
  t.mock.method(master, 'pairs', async () => [{
    expiry: '2099-12-29', strike: 125000, exchangeSegment: 'MCX_COMM',
    lotSize: 1, tickSize: 0.5, priceMultiplier: 0.1,
    CE: { securityId: '123', symbol: 'GOLDM CE' }, PE: { securityId: '124', symbol: 'GOLDM PE' }
  }]);
  t.mock.method(dhan, 'credentials', () => ({ clientId: 'test' }));
  t.mock.method(dhan, 'profile', async () => ({ dhanClientId: 'test' }));
  for (const method of ['positions', 'orders', 'superOrders']) t.mock.method(dhan, method, async () => []);
  const write = t.mock.method(dhan, 'placeSuperOrder', () => { throw new Error('Unexpected broker write'); });
  const result = await ticket.preview({ expiry: '2099-12-29', strike: 125000, optionType: 'CE', lots: 1, entry: 100, target: 120, stop: 90 }, 'test');
  assert.equal(result.ticket.securityId, '123');
  assert.equal(result.ticket.exchangeSegment, 'MCX_COMM');
  assert.equal(write.mock.callCount(), 0);
});

test('preview rejects locked writes without contacting the broker', async t => {
  const live = require('../src/dhanLive');
  t.mock.method(live, 'liveEnabled', () => false);
  t.mock.method(live, 'exclusiveOrderAction', action => action());
  await assert.rejects(ticket.preview({}, 'unused'), /locked/);
});
