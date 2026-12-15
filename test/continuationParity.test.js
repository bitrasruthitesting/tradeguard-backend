'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assessContinuation } = require('../src/continuationRules');
const { strategyProfile } = require('../src/strategyProfile');

function evaluate(market, adverseOi = false) {
  const candles = Array.from({ length: 20 }, (_, i) => ({
    open: 100 + i * 2, high: 103 + i * 2, low: 99 + i * 2, close: 102 + i * 2,
    volume: i === 19 ? 150 : 100, openInterest: 100
  }));
  const oppositeCandles = candles.map(() => ({ high: 70, volume: 100, openInterest: 100 }));
  if (adverseOi) oppositeCandles[19].openInterest = 70;
  return assessContinuation({ candles, oppositeCandles, index: 19, oppositeBar: oppositeCandles[19],
    entrySide: 'CE', low: 90, reference: 135, targets: [250, 350, 450, 550, 650, 750],
    entryOffset: strategyProfile(market).entryOffset, targetReclaim: true, fixedStop: 130,
    maxRiskInr: 100000, quantity: 1, multiplier: 1 });
}

test('both markets apply the same target-reclaim indicators and adverse OI filter', () => {
  for (const market of ['NIFTY', 'GOLDM']) {
    const accepted = evaluate(market);
    assert.equal(accepted.ok, true, `${market}: ${accepted.reason}`);
    assert.equal(accepted.oi, 'neutral');
    const rejected = evaluate(market, true);
    assert.equal(rejected.ok, false);
    assert.match(rejected.reason, /open-interest/);
  }
});
