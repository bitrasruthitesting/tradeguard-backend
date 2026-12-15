'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { normalizeCandles, goldmStrategyInputs, completedBoundaryIST } = require('../src/dhanCandles');

test('Dhan OHLC is normalized to the shared replay format', () => {
  assert.deepEqual(normalizeCandles({ data: { timestamp: [1700000000], open: [3058.25], high: [3060], low: [3050], close: [3059.5], volume: [12], oi: [34] } }),
    [[1700000000000, 305825, 306000, 305000, 305950, 12, 34]]);
  assert.equal(completedBoundaryIST(Date.parse('2026-12-15T07:32:19Z')), '2026-12-15 13:00:00');
});

test('GOLDM replay preserves selected lots and uses the contract tick and multiplier', () => {
  const pair = { underlying: 'GOLDM', exchangeSegment: 'MCX_COMM', lotSize: 100, tickSize: 0.5, priceMultiplier: 0.1, CE: {}, PE: {} };
  const inputs = goldmStrategyInputs({ lots: 3, lotSize: 100, high: 3058 }, pair);
  assert.equal(inputs.levels.lots, 3);
  assert.equal(inputs.levels.priceMultiplier, 0.1);
  assert.equal(inputs.instruments.tickSize, 0.5);
  assert.throws(() => goldmStrategyInputs({ lots: 1, lotSize: 1 }, pair), /units per lot/);
  assert.throws(() => goldmStrategyInputs({ lotSize: 100 }, { ...pair, underlying: 'NIFTY' }), /GOLDM/);
});
