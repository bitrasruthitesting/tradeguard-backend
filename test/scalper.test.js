'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeConfig,
  isAllowedSessionTime,
  checkScalpLocks,
  evaluateScalpEntry,
  computeScalpStopPaise,
  evaluateScalpExit,
  runScalperBacktest,
} = require('../src/scalperEngine');
const { hasV1Conflict } = require('../src/scalperLive');

const ist = (hhmm, date = '2027-01-01') => Date.parse(`${date}T${hhmm}:00+05:30`);

function makeBar(ts, o, h, l, c, v = 1000) {
  return [ts, o, h, l, c, v];
}

test('scalper session window skips opening 5m, lunch chop and post-15:05 IST', () => {
  const cfg = normalizeConfig({ skipLunchChop: true });
  assert.equal(isAllowedSessionTime(ist('09:17'), cfg).ok, false);
  assert.equal(isAllowedSessionTime(ist('09:20'), cfg).ok, true);
  assert.equal(isAllowedSessionTime(ist('12:30'), cfg).ok, false);
  assert.equal(isAllowedSessionTime(ist('13:15'), cfg).ok, true);
  assert.equal(isAllowedSessionTime(ist('15:05'), cfg).ok, false);
  assert.equal(isAllowedSessionTime(ist('12:30'), normalizeConfig({ skipLunchChop: false })).ok, true);
});

test('scalper entry catches clean micro-breakout, rejects long upper wick and simultaneous both-leg surge', () => {
  const cfg = normalizeConfig({ breakoutLookback: 3, minVolRatio: 1.25 });
  const baseTs = ist('10:00');
  const flat = (n) => Array.from({ length: n }, (_, i) => ({
    timestamp: baseTs + i * 60000,
    open: 10000, high: 10200, low: 9900, close: 10100, volume: 1000,
  }));
  const ceGood = [...flat(6), { timestamp: baseTs + 6 * 60000, open: 10100, high: 10600, low: 10080, close: 10550, volume: 1800 }];
  const peFlat = [...flat(6), { timestamp: baseTs + 6 * 60000, open: 10100, high: 10150, low: 9800, close: 9850, volume: 900 }];
  const hit = evaluateScalpEntry(ceGood, peFlat, cfg, { now: baseTs + 6 * 60000, ceSpreadPaise: 40 });
  assert.equal(hit.side, 'CE');
  assert.equal(hit.triggerType, 'MICRO_BREAKOUT');

  // Wide spread blocks entry
  assert.equal(evaluateScalpEntry(ceGood, peFlat, cfg, { now: baseTs + 6 * 60000, ceSpreadPaise: 150 }).side, null);

  // Huge upper wick blocks entry
  const ceWick = [...flat(6), { timestamp: baseTs + 6 * 60000, open: 10100, high: 11200, low: 10080, close: 10300, volume: 2000 }];
  assert.equal(evaluateScalpEntry(ceWick, peFlat, cfg, { now: baseTs + 6 * 60000 }).side, null);

  // Both CE and PE surging together -> chop spike, skip
  assert.equal(evaluateScalpEntry(ceGood, ceGood, cfg, { now: baseTs + 6 * 60000 }).side, null);
});

test('scalper stop locks breakeven at +5 pts and scales giveback 35% -> 25% -> 20%', () => {
  const cfg = normalizeConfig({ stopLossPts: 5, breakevenPts: 5, breakevenOffsetPts: 1, givebackMinBufferPts: 3 });
  const entry = 15000;
  // Below +5 pts: keep initial -5 pt stop
  assert.equal(computeScalpStopPaise(0, entry, 15400, cfg), 14500);
  // At +5 pts: snap to breakeven + 1 pt = 15100
  assert.equal(computeScalpStopPaise(14500, entry, 15500, cfg), 15100);
  // At +10 pts (16000): 35% giveback (350) -> 15650 (65% locked)
  assert.equal(computeScalpStopPaise(15100, entry, 16000, cfg), 15650);
  // At +16 pts (16600): 25% giveback (400) -> 16200 (75% locked)
  assert.equal(computeScalpStopPaise(15650, entry, 16600, cfg), 16200);
  // At +25 pts (17500): 20% giveback (500) -> 17000 (80% locked)
  assert.equal(computeScalpStopPaise(16200, entry, 17500, cfg), 17000);
  // Never lowers stop
  assert.equal(computeScalpStopPaise(17200, entry, 17500, cfg), 17200);
});

test('scalper exits trigger on adverse flip, spike exhaustion and 3-min time stop', () => {
  const cfg = normalizeConfig({ adverseFlipPts: 3, timeStopMinutes: 3, timeStopMinGainPts: 3, spikeExhaustPeakPts: 12, spikeExhaustDropPts: 3 });
  const t0 = ist('10:00');
  const pos = { entryPaise: 15000, stopPaise: 14500, highWatermarkPaise: 15000, openedAt: t0 };
  assert.equal(evaluateScalpExit(pos, { price: 14690 }, cfg, t0 + 30000).reason, 'ADVERSE_FLIP_EXIT');
  assert.equal(evaluateScalpExit({ ...pos, highWatermarkPaise: 16300 }, { price: 15950 }, cfg, t0 + 60000).reason, 'SPIKE_EXHAUST_BANK');
  assert.equal(evaluateScalpExit({ ...pos, highWatermarkPaise: 15200 }, { price: 15050 }, cfg, t0 + 180000).reason, 'TIME_STOP');
  assert.equal(evaluateScalpExit({ ...pos, highWatermarkPaise: 15400 }, { price: 15300 }, cfg, t0 + 180000).exit, false);
});

test('scalper locks enforce daily loss, profit floor, consecutive losses and trade cap', () => {
  const cfg = normalizeConfig({ lots: 2, maxTradesPerDay: 5, maxConsecutiveLosses: 3 }); // maxLoss=4000, floorAct=4000
  assert.equal(checkScalpLocks({ dayNetPnlInr: -4000 }, cfg, 1000).code, 'DAILY_LOSS_LOCK');
  assert.equal(checkScalpLocks({ dayPeakNetPnlInr: 6000, dayNetPnlInr: 2900 }, cfg, 1000).code, 'PROFIT_FLOOR_LOCK');
  assert.equal(checkScalpLocks({ consecutiveLosses: 3 }, cfg, 1000).code, 'CONSECUTIVE_LOSS_LOCK');
  assert.equal(checkScalpLocks({ tradesCount: 5 }, cfg, 1000).code, 'MAX_TRADES_LOCK');
  assert.equal(checkScalpLocks({ pausedUntil: 5000 }, cfg, 1000).code, 'COOLDOWN');
  assert.equal(checkScalpLocks({ dayNetPnlInr: 500, tradesCount: 1 }, cfg, 1000).allowed, true);
});

test('runScalperBacktest computes trades, charges, equity curve and mutual exclusion against V1', () => {
  const base = ist('09:30');
  const ce = [];
  const pe = [];
  for (let i = 0; i < 15; i += 1) {
    const ts = base + i * 60000;
    if (i < 6) {
      ce.push(makeBar(ts, 15000, 15100, 14950, 15020, 1000));
      pe.push(makeBar(ts, 14000, 14100, 13900, 13980, 1000));
    } else if (i === 6) {
      // Strong CE micro-breakout
      ce.push(makeBar(ts, 15020, 15500, 15000, 15450, 2200));
      pe.push(makeBar(ts, 13980, 14000, 13500, 13550, 1100));
    } else if (i <= 9) {
      // Strong continuation up to +18 pts
      const c = 15450 + (i - 6) * 500;
      ce.push(makeBar(ts, c - 450, c + 100, c - 500, c, 1500));
      pe.push(makeBar(ts, 13500, 13550, 13000, 13050, 900));
    } else {
      // Sharp reversal hits trailing profit stop cleanly
      ce.push(makeBar(ts, 16900, 16950, 15900, 16000, 1800));
      pe.push(makeBar(ts, 13050, 13900, 13000, 13800, 1200));
    }
  }
  const res = runScalperBacktest({ ceCandles: ce, peCandles: pe, date: '2027-01-01', config: { lots: 1, candleSize: '1m', roundTripChargesPerTradeInr: 75 } });
  assert.ok(res.metrics.trades >= 1);
  assert.ok(res.metrics.chargesInr >= 75);
  assert.ok(res.metrics.netPnlInr > 0, `Expected positive net PnL, got ${res.metrics.netPnlInr}`);
  assert.equal(res.equityCurve.length, res.metrics.trades);

  // Mutual exclusion against V1 live monitor on the same strike
  const contract = { CE: { symbol: 'NIFTY05JAN27C25200' }, PE: { symbol: 'NIFTY05JAN27P25200' } };
  assert.equal(hasV1Conflict(contract, [{ monitoredPair: contract }]), true);
  assert.equal(hasV1Conflict(contract, [{ monitoredPair: { CE: { symbol: 'NIFTY05JAN27C25400' }, PE: { symbol: 'NIFTY05JAN27P25400' } } }]), false);
});
