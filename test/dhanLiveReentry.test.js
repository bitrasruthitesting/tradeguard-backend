'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { assessGoldmReentry, candleObjects } = require('../src/dhanLiveReentry');

const ce = Array.from({ length: 20 }, (_, i) => ({
  timestamp: i * 300000, open: 88 + i, high: 90.2 + i, low: 87.5 + i,
  close: 90 + i, volume: i === 19 ? 130 : 100, openInterest: 1000
}));
const pe = ce.map(bar => ({ ...bar, open: 60, high: 61, low: 59, close: 60 }));
const levels = { high: 100, low: 80, targets: [105, 200, 300, 400, 500, 600], takeProfit: 550 };
const input = { context: { kind: 'BREAK', entrySide: 'CE' }, ce, pe, ceQuote: 110, peQuote: 60,
  levels, tickSize: 0.5, quantity: 1, multiplier: 0.1, maxRisk: 1000 };

test('break re-entry requires the live High and a completed confirmation, then uses live quote + 20', () => {
  const result = assessGoldmReentry(input);
  assert.equal(result.state, 'READY');
  assert.equal(result.limit, 130);
  assert.equal(result.targetIndex, 1);
  assert.equal(assessGoldmReentry({ ...input, ceQuote: 99 }).state, 'WAIT');
  assert.equal(assessGoldmReentry({ ...input, peQuote: 80 }).state, 'INVALIDATED');
  assert.equal(assessGoldmReentry({ ...input, ce: ce.map(bar => ({ ...bar, volume: 0 })) }).state, 'WAIT');
});

test('target re-entry uses the target reclaim filter and rejects exhausted GOLDM targets', () => {
  const context = { kind: 'TARGET', entrySide: 'CE', targetIndex: 0, stop: 90, exitCandle: ce[18].timestamp };
  assert.equal(assessGoldmReentry({ ...input, context }).state, 'READY');
  assert.equal(assessGoldmReentry({ ...input, context: { ...context, exitCandle: ce[19].timestamp + 1 } }).state, 'WAIT');
  assert.equal(assessGoldmReentry({ ...input, context, ceQuote: 490 }).state, 'WAIT');
});

test('Dhan candles are converted from paise for the shared confirmation rules', () => {
  assert.deepEqual(candleObjects([[300000, 10000, 11000, 9500, 10500, 20, 30]])[0],
    { timestamp: 300000, open: 100, high: 110, low: 95, close: 105, volume: 20, openInterest: 30 });
});
