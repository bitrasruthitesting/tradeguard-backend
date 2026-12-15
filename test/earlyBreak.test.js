'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { assessEarlyBreak } = require('../src/earlyBreak');

const assess = values => assessEarlyBreak({ low: 2656, high: 3058, threshold: 100, ...values });

test('GOLDM requires a break more than 100 points below Low', () => {
  assert.equal(assess({ ce: 2556, pe: 3100 }).state, 'WAITING');
  assert.deepEqual(assess({ ce: 2555.5, pe: 3100 }), { state: 'TRIGGERED', breakSide: 'CE', entrySide: 'PE', entryQuote: 3100 });
  assert.equal(assess({ ce: 3100, pe: 2555.5 }).entrySide, 'CE');
});

test('waits for High and invalidates a recovered break leg', () => {
  assert.equal(assess({ ce: 2500, pe: 3000 }).state, 'WAITING_HIGH');
  assert.equal(assess({ ce: 2600, pe: 3058, previousSide: 'CE' }).state, 'TRIGGERED');
  assert.equal(assess({ ce: 2656, pe: 3058, previousSide: 'CE' }).state, 'INVALIDATED');
  assert.equal(assess({ ce: 2500, pe: 2500 }).state, 'AMBIGUOUS');
  assert.equal(assess({ ce: 0, pe: 3100 }).state, 'UNAVAILABLE');
});
