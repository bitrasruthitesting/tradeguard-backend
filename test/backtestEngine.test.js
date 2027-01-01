'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { runBacktest } = require('../src/backtestEngine');
const strategy = require('../src/strategyEngine');

const T0 = Date.UTC(2025, 10, 20, 3, 45);
const bar = (timestamp, open, high, low, close, volume = 100) => [timestamp, open, high, low, close, volume];
const config = overrides => ({
  market: 'NIFTY', candleSize: '5m', lots: 1, lotSize: 65, tickSizePaise: 5, priceMultiplier: 1,
  highPaise: 12000, lowPaise: 10000, targetsPaise: [12500, 13000, 13500, 14000, 14500, 15000],
  estimatedRoundTripCostsInr: 20, slippagePaisePerUnit: 0, ...overrides
});

test('does not block a qualified entry based on estimated per-trade or daily loss caps', () => {
  const result = runBacktest({
    config: config({ lots: 10, maxTradesPerDay: 2 }),
    ceCandles: [bar(T0, 11000, 11500, 10800, 11300), bar(T0 + 300000, 11900, 12100, 11800, 12000)],
    peCandles: [bar(T0, 8800, 8900, 8500, 8600), bar(T0 + 300000, 8600, 8900, 8400, 8800)]
  });
  assert.ok(result.events.some(event => event.type === 'ENTRY'));
  assert.ok(!result.events.some(event => event.type === 'ENTRY_BLOCKED_RISK'));
});

test('daily realized loss does not lock later entries; the configured trade count still applies', () => {
  const result = runBacktest({
    config: config({ lots: 10, maxTradesPerDay: 2, cooldownBarsAfterLoss: 0 }),
    ceCandles: [
      bar(T0, 11000, 11500, 10800, 11300),
      bar(T0 + 300000, 11900, 12100, 11800, 12000),
      bar(T0 + 600000, 10000, 10500, 9000, 9500),
      bar(T0 + 900000, 11000, 11500, 10800, 11300),
      bar(T0 + 1200000, 11900, 12100, 11800, 12000)
    ],
    peCandles: [
      bar(T0, 8800, 8900, 8500, 8600),
      bar(T0 + 300000, 8600, 8900, 8400, 8800),
      bar(T0 + 600000, 8800, 8900, 8000, 8500),
      bar(T0 + 900000, 8800, 8900, 8500, 8600),
      bar(T0 + 1200000, 8600, 8900, 8400, 8800)
    ]
  });
  assert.equal(result.events.filter(event => event.type === 'ENTRY').length, 2);
  assert.ok(!result.events.some(event => event.type === 'ENTRY_BLOCKED_RISK'));
});

test('capitalProtection dynamically locks NIFTY V1 backtest on daily max loss or consecutive losses', () => {
  const lossLocked = runBacktest({
    config: config({
      lots: 10,
      maxTradesPerDay: 2,
      cooldownBarsAfterLoss: 0,
      capitalProtection: {
        enabled: true,
        maxDailyLossInr: 1000,
        profitFloorActivationInr: 2000,
        profitFloorPct: 0.5,
        maxConsecutiveLosses: 0,
      },
    }),
    ceCandles: [
      bar(T0, 11000, 11500, 10800, 11300),
      bar(T0 + 300000, 11900, 12100, 11800, 12000),
      bar(T0 + 600000, 10000, 10500, 9000, 9500),
      bar(T0 + 900000, 11000, 11500, 10800, 11300),
      bar(T0 + 1200000, 11900, 12100, 11800, 12000),
    ],
    peCandles: [
      bar(T0, 8800, 8900, 8500, 8600),
      bar(T0 + 300000, 8600, 8900, 8400, 8800),
      bar(T0 + 600000, 8800, 8900, 8000, 8500),
      bar(T0 + 900000, 8800, 8900, 8500, 8600),
      bar(T0 + 1200000, 8600, 8900, 8400, 8800),
    ],
  });
  assert.equal(lossLocked.events.filter(event => event.type === 'ENTRY').length, 1);
  assert.equal(lossLocked.capitalProtection.lockedBy, 'DAILY_LOSS_LOCK');

  const streakLocked = runBacktest({
    config: config({
      lots: 1,
      maxTradesPerDay: 2,
      cooldownBarsAfterLoss: 0,
      capitalProtection: {
        enabled: true,
        maxDailyLossInr: 100000,
        profitFloorActivationInr: 50000,
        profitFloorPct: 0.5,
        maxConsecutiveLosses: 1,
      },
    }),
    ceCandles: [
      bar(T0, 11000, 11500, 10800, 11300),
      bar(T0 + 300000, 11900, 12100, 11800, 12000),
      bar(T0 + 600000, 10000, 10500, 9000, 9500),
      bar(T0 + 900000, 11000, 11500, 10800, 11300),
      bar(T0 + 1200000, 11900, 12100, 11800, 12000),
    ],
    peCandles: [
      bar(T0, 8800, 8900, 8500, 8600),
      bar(T0 + 300000, 8600, 8900, 8400, 8800),
      bar(T0 + 600000, 8800, 8900, 8000, 8500),
      bar(T0 + 900000, 8800, 8900, 8500, 8600),
      bar(T0 + 1200000, 8600, 8900, 8400, 8800),
    ],
  });
  assert.equal(streakLocked.events.filter(event => event.type === 'ENTRY').length, 1);
  assert.equal(streakLocked.capitalProtection.lockedBy, 'CONSECUTIVE_LOSS_LOCK');

  const tradesLocked = runBacktest({
    config: config({
      lots: 1,
      maxTradesPerDay: 5,
      cooldownBarsAfterLoss: 0,
      capitalProtection: {
        enabled: true,
        maxDailyLossInr: 100000,
        profitFloorActivationInr: 50000,
        profitFloorPct: 0.5,
        maxConsecutiveLosses: 0,
        maxTradesPerDay: 1,
      },
    }),
    ceCandles: [
      bar(T0, 11000, 11500, 10800, 11300),
      bar(T0 + 300000, 11900, 12100, 11800, 12000),
      bar(T0 + 600000, 10000, 10500, 9000, 9500),
      bar(T0 + 900000, 11000, 11500, 10800, 11300),
      bar(T0 + 1200000, 11900, 12100, 11800, 12000),
    ],
    peCandles: [
      bar(T0, 8800, 8900, 8500, 8600),
      bar(T0 + 300000, 8600, 8900, 8400, 8800),
      bar(T0 + 600000, 8800, 8900, 8000, 8500),
      bar(T0 + 900000, 8800, 8900, 8500, 8600),
      bar(T0 + 1200000, 8600, 8900, 8400, 8800),
    ],
  });
  assert.equal(tradesLocked.events.filter(event => event.type === 'ENTRY').length, 1);
  assert.equal(tradesLocked.capitalProtection.lockedBy, 'MAX_TRADES_LOCK');
});

test('exits a pre-T1 reversal at High minus ₹10 and can re-enter on a fresh below-Low signal', () => {
  const result = runBacktest({
    config: config({ maxTradesPerDay: 2, cooldownBarsAfterLoss: 0 }),
    ceCandles: [
      bar(T0, 11000, 11500, 10800, 11300),
      bar(T0 + 300000, 11900, 12100, 11800, 12000),
      bar(T0 + 600000, 11000, 11500, 10250, 11000),
      bar(T0 + 900000, 11500, 11800, 11200, 11600),
      bar(T0 + 1200000, 11800, 12200, 11700, 12100)
    ],
    peCandles: [
      bar(T0, 8800, 8900, 8500, 8600),
      bar(T0 + 300000, 8600, 8900, 8400, 8800),
      bar(T0 + 600000, 8800, 8900, 8000, 8500),
      bar(T0 + 900000, 8800, 8900, 8500, 8600),
      bar(T0 + 1200000, 8600, 8900, 8400, 8800)
    ]
  });
  const exits = result.events.filter(event => event.type === 'EXIT');
  assert.match(exits[0].message, /PRE_T1_REVERSAL/);
  assert.equal(exits[0].exitPaise, 10300);
  assert.equal(result.events.filter(event => event.type === 'ENTRY').length, 2);
});

test('strictly validates target ordering and accepts levels that do not align to exchange ticks', () => {
  assert.throws(() => runBacktest({ config: config({ targetsPaise: [12500, 12400, 13500, 14000, 14500, 15000] }), ceCandles: [bar(T0, 10000, 10000, 10000, 10000)], peCandles: [bar(T0, 10000, 10000, 10000, 10000)] }), /targets must increase strictly/i);
  assert.doesNotThrow(() => runBacktest({ config: config({ highPaise: 12001, lowPaise: 10001, targetsPaise: [12501, 13001, 13501, 14001, 14501, 15001] }), ceCandles: [bar(T0, 10000, 10000, 10000, 10000)], peCandles: [bar(T0, 10000, 10000, 10000, 10000)] }));
});

test('breakout is signaled on a full-range-below-Low candle, then opposite recovery exits first', () => {
  const ce = [
    bar(T0, 11000, 11500, 10800, 11300),
    bar(T0 + 300000, 11900, 12100, 11800, 12000),
    bar(T0 + 600000, 12000, 12500, 11900, 12400)
  ];
  const pe = [
    bar(T0, 8800, 8900, 8500, 8600),
    bar(T0 + 300000, 8600, 8900, 8400, 8800),
    bar(T0 + 600000, 9800, 10200, 9600, 10100)
  ];
  const result = runBacktest({ config: config(), ceCandles: ce, peCandles: pe });
  assert.equal(result.trades.length, 1);
  assert.equal(result.trades[0].side, 'CE');
  assert.equal(result.trades[0].exitReason, 'OPPOSITE_LEG_RECOVERY');
  assert.equal(result.metrics.trades, 1);
  assert.equal(result.metrics.simulatedOrders, 2);
  assert.equal(result.metrics.estimatedChargesInr, 20);
  assert.ok(result.events.some(event => event.type === 'SIGNAL'));
  assert.ok(result.events.some(event => event.type === 'ENTRY'));
});

test('does not enter on an incomplete candle or when both legs qualify together', () => {
  const sameTime = T0;
  const result = runBacktest({
    config: config(),
    ceCandles: [bar(sameTime, 8800, 8900, 8500, 8600), { timestamp: sameTime + 300000, openPaise: 8800, highPaise: 8900, lowPaise: 8500, closePaise: 8600, volume: 10, complete: false }],
    peCandles: [bar(sameTime, 8800, 8900, 8500, 8600), bar(sameTime + 300000, 8800, 8900, 8500, 8600)]
  });
  assert.equal(result.trades.length, 0);
  assert.ok(result.events.some(event => event.type === 'AMBIGUOUS_SIGNAL'));
});

test('rejects non-overlapping CE and PE data instead of fabricating alignment', () => {
  assert.throws(() => runBacktest({ config: config(), ceCandles: [bar(T0, 11000, 11500, 10800, 11300)], peCandles: [bar(T0 + 300000, 9800, 9900, 9500, 9600)] }), /do not share any aligned completed candles/);
});

test('rejects candles that do not belong to the selected replay date', () => {
  assert.throws(() => runBacktest({ date: '2025-11-21', config: config(), ceCandles: [bar(T0, 11000, 11500, 10800, 11300)], peCandles: [bar(T0, 9800, 9900, 9500, 9600)] }), /does not match the candle data date/);
});

test('uses completed opposite-leg close + ₹5 when High was already crossed', () => {
  const result = runBacktest({
    config: config(),
    ceCandles: [
      bar(T0, 12200, 12600, 12100, 12500),
      bar(T0 + 300000, 12500, 13100, 12400, 13000)
    ],
    peCandles: [
      bar(T0, 8800, 8900, 8500, 8600),
      bar(T0 + 300000, 8600, 8900, 8400, 8800)
    ]
  });
  const signal = result.events.find(event => event.type === 'SIGNAL');
  assert.equal(signal.triggerPaise, 13000);
  assert.equal(result.trades[0].entryPaise, 13000);
});

test('opposite-leg recovery threshold is exactly Low + ₹2', () => {
  assert.equal(strategy.evaluateOppositeLegTick({ positionSide: 'CE', oppositeLastPaise: 10199, lowPaise: 10000 }).exit, false);
  assert.equal(strategy.evaluateOppositeLegTick({ positionSide: 'CE', oppositeLastPaise: 10200, lowPaise: 10000 }).exit, true);
});
