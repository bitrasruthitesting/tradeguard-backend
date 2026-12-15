'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { strategyProfile } = require('../src/strategyProfile');
// Validation is pure. Avoid connecting to or requiring a MongoDB driver in this test.
const storePath = require.resolve('../src/mongoStore');
require.cache[storePath] = { id: storePath, filename: storePath, loaded: true, exports: {} };
const { validate, isEntryCutoffReached } = require('../src/paperTrading');

test('market profiles preserve the configured entry offsets and cutoffs', () => {
  assert.equal(strategyProfile('NIFTY').deepBreak, 20);
  assert.equal(strategyProfile('GOLDM').deepBreak, 100);
  assert.equal(strategyProfile('NIFTY').entryOffset, 5);
  assert.equal(strategyProfile('GOLDM').entryOffset, 20);
  assert.equal(strategyProfile('NIFTY').entryCutoff, '15:25:00');
  assert.equal(strategyProfile('GOLDM').entryCutoff, '23:15:00');
});

test('both markets use flexible checkpoints during replay', () => {
  for (const underlying of ['NIFTY', 'GOLDM']) {
    const levels = validate({ underlying, date: '2026-12-15', expiry: '2026-12-29', strike: 100, lots: 3, lotSize: 1, high: 100, low: 90, targets: [110, 120, 130, 140, 150, 160] });
    assert.equal(levels.checkpointOnly, true);
    assert.equal(levels.lateEntryOffset, strategyProfile(underlying).entryOffset);
  }
});

test('entry cutoffs use IST and include the cutoff minute', () => {
  for (const [market, cutoff] of [['NIFTY', '15:25'], ['GOLDM', '23:15']]) {
    const before = market === 'NIFTY' ? '15:24:59' : '23:14:59';
    assert.equal(isEntryCutoffReached(market, Date.parse(`2026-12-15T${before}+05:30`)), false);
    assert.equal(isEntryCutoffReached(market, Date.parse(`2026-12-15T${cutoff}:00+05:30`)), true);
  }
});
