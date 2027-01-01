'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const {
  normalizeConfig,
  estimatedChargesInr,
  computeAdaptiveScalpParams,
  isAllowedSessionTime,
  checkScalpLocks,
  capTradeConfigToBudget,
  evaluateParentIndex,
  checkParentFlipExit,
  evaluateScalpEntry,
  computeScalpStopPaise,
  evaluateScalpExit,
  runScalperBacktest,
} = require('../src/scalperEngine');
const { hasV1Conflict, rankStrikesForScalp, recentWeekdaysIST, pickDayAtmStrike, aggregateExpiryDays } = require('../src/scalperLive');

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
  const cfg = normalizeConfig({ lots: 2, maxTradesPerDay: 5, maxConsecutiveLosses: 3 }); // maxLoss=2400 (2*1200), floorAct=3000 (2*1500)
  assert.equal(checkScalpLocks({ dayNetPnlInr: -2400 }, cfg, 1000).code, 'DAILY_LOSS_LOCK');
  assert.equal(checkScalpLocks({ dayPeakNetPnlInr: 6000, dayNetPnlInr: 2900 }, cfg, 1000).code, 'PROFIT_FLOOR_LOCK');
  assert.equal(checkScalpLocks({ consecutiveLosses: 3 }, cfg, 1000).code, 'CONSECUTIVE_LOSS_LOCK');
  assert.equal(checkScalpLocks({ tradesCount: 5 }, cfg, 1000).code, 'MAX_TRADES_LOCK');
  assert.equal(checkScalpLocks({ pausedUntil: 5000 }, cfg, 1000).code, 'COOLDOWN');
  assert.equal(checkScalpLocks({ dayNetPnlInr: 500, tradesCount: 1 }, cfg, 1000).allowed, true);
  // Pro presets & lot-scaled charges
  const p5 = normalizeConfig({ candleSize: '5m', lots: 10 });
  assert.equal(p5.stopLossPts, 7);
  assert.equal(p5.breakevenPts, 8);
  assert.equal(p5.adverseFlipPts, 5);
  assert.equal(p5.timeStopMinutes, 10);
  assert.equal(p5.maxTradesPerDay, 5);
  assert.equal(p5.maxDailyLossInr, 12000);
  assert.equal(p5.roundTripChargesPerTradeInr, estimatedChargesInr(10));
  const p1 = normalizeConfig({ candleSize: '1m', lots: 1 });
  assert.equal(p1.stopLossPts, 6);
  assert.equal(p1.timeStopMinutes, 5);
  assert.equal(p1.maxTradesPerDay, 6);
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

test('parent NIFTY index filter blocks counter-trend entries and triggers early flip exit', () => {
  const cfg = normalizeConfig({ useParentIndex: true, parentFlipPts: 15, breakoutLookback: 3, minVolRatio: 1.25 });
  const baseTs = ist('10:00');
  const bearIdx = [
    { timestamp: baseTs, open: 2520000, high: 2521000, low: 2519000, close: 2519500 },
    { timestamp: baseTs + 60000, open: 2519500, high: 2520000, low: 2518000, close: 2518500 },
    { timestamp: baseTs + 120000, open: 2518500, high: 2519000, low: 2517000, close: 2517500 },
    { timestamp: baseTs + 180000, open: 2517500, high: 2517800, low: 2515000, close: 2515500 },
  ];
  const bearParent = evaluateParentIndex(bearIdx);
  assert.equal(bearParent.ready, true);
  assert.equal(bearParent.bias, 'BEARISH');
  assert.equal(bearParent.bearBreak, true);

  // Even a strong CE option bar is blocked when Parent NIFTY Spot is BEARISH
  const flat = (n) => Array.from({ length: n }, (_, i) => ({
    timestamp: baseTs + i * 60000, open: 10000, high: 10200, low: 9900, close: 10100, volume: 1000,
  }));
  const ceGood = [...flat(6), { timestamp: baseTs + 6 * 60000, open: 10100, high: 10600, low: 10080, close: 10550, volume: 1800 }];
  const peWeak = [...flat(6), { timestamp: baseTs + 6 * 60000, open: 10100, high: 10150, low: 9800, close: 9850, volume: 900 }];
  const blocked = evaluateScalpEntry(ceGood, peWeak, cfg, { now: baseTs + 6 * 60000, parentInfo: bearParent });
  assert.equal(blocked.side, null);
  assert.match(blocked.reason, /Parent NIFTY \(BEARISH\)/);

  // Holding CE gets immediate early exit on bearish parent break
  assert.equal(checkParentFlipExit({ side: 'CE', entryIndexPaise: 2518000 }, bearParent, cfg).exit, true);
  // Drop >= 15 pts from entry index triggers exit even without bearBreak
  assert.equal(checkParentFlipExit(
    { side: 'CE', entryIndexPaise: 2520000 },
    { ready: true, bias: 'NEUTRAL', ltpPaise: 2518400, bearBreak: false, bullBreak: false },
    cfg,
  ).reason, 'PARENT_INDEX_DROP_EXIT');
});

test('rankStrikesForScalp picks sweet-spot delta Greeks and skips V1-armed strike automatically', () => {
  const mkPair = (strike, ceId, peId) => ({
    strike,
    expiry: '2027-01-05',
    CE: { id: ceId, symbol: `NIFTY05JAN27C${strike}` },
    PE: { id: peId, symbol: `NIFTY05JAN27P${strike}` },
  });
  const candidates = [mkPair(25150, 1, 2), mkPair(25200, 3, 4), mkPair(25250, 5, 6)];
  const quotes = {
    data: {
      1: { last_trade_price: 17000, top_bid_price: 16990, top_ask_price: 17010, greeks: { delta: 0.56, gamma: 0.001, theta: -5 } },
      2: { last_trade_price: 9000, top_bid_price: 8990, top_ask_price: 9010, greeks: { delta: -0.44, gamma: 0.001, theta: -4 } },
      // 25200 is the #1 textbook ATM strike (delta 0.50/-0.50)
      3: { last_trade_price: 13000, top_bid_price: 12995, top_ask_price: 13005, greeks: { delta: 0.50, gamma: 0.0012, theta: -5 } },
      4: { last_trade_price: 12500, top_bid_price: 12495, top_ask_price: 12505, greeks: { delta: -0.50, gamma: 0.0012, theta: -5 } },
      // 25250 is slightly OTM with wider spread
      5: { last_trade_price: 9500, top_bid_price: 9480, top_ask_price: 9520, greeks: { delta: 0.39, gamma: 0.0009, theta: -5 } },
      6: { last_trade_price: 16000, top_bid_price: 15980, top_ask_price: 16020, greeks: { delta: -0.61, gamma: 0.0009, theta: -5 } },
    },
  };
  // Without V1 conflict -> picks 25200
  const noV1 = rankStrikesForScalp(candidates, quotes, 25200, []);
  assert.equal(noV1.selected.strike, 25200);
  assert.deepEqual(noV1.skippedV1, []);
  // With V1 armed on 25200 -> skips 25200 and automatically picks next best (25150)!
  const withV1 = rankStrikesForScalp(candidates, quotes, 25200, [
    { monitoredPair: candidates[1] },
  ]);
  assert.equal(withV1.selected.strike, 25150);
  assert.deepEqual(withV1.skippedV1, [25200]);
  assert.equal(withV1.selected.hasGreeks, true);
});

test('weighted 70/100 score catches strong afternoon breakout below lagged session VWAP', () => {
  const cfg = normalizeConfig({ breakoutLookback: 3, minVolRatio: 1.25, minEntryScore: 70 });
  const baseTs = ist('14:10');
  // Earlier huge morning volume high at ₹200 drags session VWAP well above ₹131
  const bars = [
    { timestamp: baseTs, open: 19500, high: 20000, low: 19400, close: 19800, volume: 100000 },
    ...Array.from({ length: 30 }, (_, i) => ({
      timestamp: baseTs + (i + 1) * 60000,
      open: 12100, high: 12400, low: 11900, close: 12200, volume: 1000,
    })),
    // Exact 14:25 candle: open 122.50 -> close 131.50 (+9 pts), tiny upper wick, strong volume
    { timestamp: baseTs + 31 * 60000, open: 12250, high: 13200, low: 12200, close: 13150, volume: 2100 },
  ];
  const peBars = bars.map((b) => ({ ...b, open: 11000, high: 11100, low: 10500, close: 10600, volume: 900 }));
  const hit = evaluateScalpEntry(bars, peBars, cfg, { now: baseTs + 31 * 60000, ceSpreadPaise: 30 });
  assert.equal(hit.side, 'CE');
  assert.ok(hit.score >= 70, `Expected score >= 70, got ${hit.score}`);
  assert.equal(hit.ce.checks.aboveVwap, false);
  assert.equal(hit.ce.checks.aboveEma20, true);
});

test('expiry multi-day helpers pick weekdays, daily ATM strike and aggregate P&L cleanly', () => {
  // 2027-01-01 is Friday -> last 3 weekdays are Wed 30, Thu 31, Fri 01
  assert.deepEqual(recentWeekdaysIST('2027-01-01', 3), ['2026-12-30', '2026-12-31', '2027-01-01']);
  // Skips Saturday/Sunday on Monday
  assert.deepEqual(recentWeekdaysIST('2027-01-04', 3), ['2026-12-31', '2027-01-01', '2027-01-04']);
  const rows = [{ strike: 25100 }, { strike: 25150 }, { strike: 25200 }, { strike: 25250 }];
  assert.equal(pickDayAtmStrike(rows, 25162).strike, 25150);
  assert.equal(pickDayAtmStrike(rows, 25210).strike, 25200);
  const agg = aggregateExpiryDays([
    { date: '2026-12-30', selectedStrike: 25150, metrics: { trades: 3, wins: 2, losses: 1, grossPnlInr: 1225, chargesInr: 225, netPnlInr: 1000 }, trades: [{ netPnlInr: 700 }, { netPnlInr: 600 }, { netPnlInr: -300 }] },
    { date: '2026-12-31', selectedStrike: 25200, metrics: { trades: 2, wins: 0, losses: 2, grossPnlInr: -350, chargesInr: 150, netPnlInr: -500 }, trades: [{ netPnlInr: -250 }, { netPnlInr: -250 }] },
    { date: '2027-01-01', selectedStrike: 25200, metrics: { trades: 2, wins: 2, losses: 0, grossPnlInr: 1650, chargesInr: 150, netPnlInr: 1500 }, trades: [{ netPnlInr: 900 }, { netPnlInr: 600 }] },
  ]);
  assert.equal(agg.daysWithData, 3);
  assert.equal(agg.greenDays, 2);
  assert.equal(agg.redDays, 1);
  assert.equal(agg.totalTrades, 7);
  assert.equal(agg.totalNetPnlInr, 2000);
  assert.equal(agg.bestDay.date, '2027-01-01');
  assert.equal(agg.worstDay.date, '2026-12-31');
  assert.equal(agg.profitFactor, 3.5);
});

test('computeAdaptiveScalpParams scales SL/BE/Flip/Time/Cap automatically from ATR & ADX', () => {
  const baseTs = ist('10:00');
  // Volatile 5m bars (~10 pt range -> VOLATILE regime, SL ~12, BE ~13, Flip ~10)
  const volBars = Array.from({ length: 32 }, (_, i) => ({
    timestamp: baseTs + i * 300000,
    open: 15000 + (i % 2 === 0 ? 0 : 400),
    high: 15600 + (i % 2 === 0 ? 200 : 600),
    low: 14600 + (i % 2 === 0 ? 0 : 200),
    close: 15200 + (i % 2 === 0 ? 300 : -100),
    volume: 1000,
  }));
  const volTune = computeAdaptiveScalpParams(volBars, { candleSize: '5m', autoTune: true });
  assert.equal(volTune.applied, true);
  assert.equal(volTune.regime, 'VOLATILE');
  assert.ok(volTune.config.stopLossPts >= 9);
  assert.ok(volTune.config.breakevenPts > volTune.config.stopLossPts);
  assert.ok(volTune.config.adverseFlipPts < volTune.config.stopLossPts);

  // Dead chop 5m bars (~1 pt range -> DEAD_CHOP blocks entries!)
  const deadBars = Array.from({ length: 32 }, (_, i) => ({
    timestamp: baseTs + i * 300000,
    open: 15000, high: 15100, low: 14980, close: 15020, volume: 500,
  }));
  const deadTune = computeAdaptiveScalpParams(deadBars, { candleSize: '5m', autoTune: true });
  assert.equal(deadTune.regime, 'DEAD_CHOP');
  assert.equal(deadTune.deadChop, true);

  // autoTune: false leaves manual values untouched
  const manual = computeAdaptiveScalpParams(volBars, { candleSize: '5m', autoTune: false, stopLossPts: 5 });
  assert.equal(manual.applied, false);
  assert.equal(manual.config.stopLossPts, 5);
});

test('capTradeConfigToBudget prevents breaching Max Loss ₹12,000 on 10 lots', () => {
  const cfg = normalizeConfig({ candleSize: '5m', lots: 10, stopLossPts: 10.5 }); // maxLoss=12000, charges=270, qty=650
  // After losing ₹7,095, only ₹4,905 budget remains -> SL capped to 7.0 pts (4550 + 270 = ₹4,820 <= ₹4,905)
  const capped = capTradeConfigToBudget(cfg, { dayNetPnlInr: -7095 });
  assert.ok(capped);
  assert.equal(capped.stopLossPts, 7);
  assert.ok(capped.stopLossPts * capped.quantity + capped.roundTripChargesPerTradeInr <= 4905);
  // After losing ₹10,500, only ₹1,500 remains -> checkScalpLocks blocks entry before breaching ₹12,000!
  const blocked = checkScalpLocks({ dayNetPnlInr: -10500 }, cfg, 1000);
  assert.equal(blocked.allowed, false);
  assert.equal(blocked.code, 'DAILY_LOSS_LOCK');
  assert.equal(capTradeConfigToBudget(cfg, { dayNetPnlInr: -10500 }), null);
});

test('hashReportParams matches identical inputs regardless of key order and splits when any value changes', () => {
  const { hashReportParams } = require('../src/mongoStore');
  const h1 = hashReportParams('SCALPER', { date: '2027-01-01', config: { lots: 3, stopLossPts: 7 } });
  const h2 = hashReportParams('SCALPER', { config: { stopLossPts: 7, lots: 3 }, date: '2027-01-01' });
  const hChanged = hashReportParams('SCALPER', { date: '2027-01-01', config: { lots: 4, stopLossPts: 7 } });
  const hKind = hashReportParams('NIFTY_V1', { date: '2027-01-01', config: { lots: 3, stopLossPts: 7 } });
  assert.equal(h1, h2);
  assert.notEqual(h1, hChanged);
  assert.notEqual(h1, hKind);
});

test('risk defaults override scalper auto max loss and maxConsecutiveLosses=0 disables streak lock', () => {
  const { normalizeConfig, checkScalpLocks, runScalperBacktest } = require('../src/scalperEngine');
  const cfg = normalizeConfig({ lots: 3, maxLossPerLotInr: 2500, maxDailyLossInr: 0, maxConsecutiveLosses: 0 });
  assert.equal(cfg.maxDailyLossInr, 7500);
  assert.equal(cfg.maxConsecutiveLosses, 0);

  // 5 consecutive losses should NOT trigger CONSECUTIVE_LOSS_LOCK when cap is 0
  const unlocked = checkScalpLocks({ dayNetPnlInr: -3000, tradesCount: 2, consecutiveLosses: 5 }, cfg, Date.now());
  assert.equal(unlocked.allowed, true);

  // With default cap 3, CONSECUTIVE_LOSS_LOCK triggers even when Max Loss is ₹20,000
  const cappedCfg = normalizeConfig({ lots: 3, maxDailyLossInr: 20000, maxConsecutiveLosses: 3 });
  const locked = checkScalpLocks({ dayNetPnlInr: -4500, tradesCount: 3, consecutiveLosses: 3 }, cappedCfg, Date.now());
  assert.equal(locked.allowed, false);
  assert.equal(locked.code, 'CONSECUTIVE_LOSS_LOCK');

  // Verify backtest returns diagnostics block including lunch counts & stoppedBy
  const base = Date.parse('2027-01-01T09:15:00+05:30');
  const ce = [];
  const pe = [];
  for (let i = 0; i < 15; i += 1) {
    const ts = base + i * 300000;
    ce.push([ts, 10000, 10100, 9950, 10050, 1000, 50000]);
    pe.push([ts, 10000, 10100, 9950, 10000, 1000, 50000]);
  }
  const bt = runScalperBacktest({ ceCandles: ce, peCandles: pe, config: { candleSize: '5m', lots: 1, skipLunchChop: true, autoTune: false }, date: '2027-01-01' });
  assert.ok(bt.diagnostics);
  assert.equal(bt.diagnostics.skipLunchChop, true);
  assert.equal(typeof bt.diagnostics.lunchSignalsBlocked, 'number');
  assert.equal(typeof bt.diagnostics.stoppedBy, 'string');
});
