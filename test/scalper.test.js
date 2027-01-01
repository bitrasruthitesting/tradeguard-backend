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
const { hasV1Conflict, rankStrikesForScalp, recentWeekdaysIST, weekdaysBetweenIST, pickDayAtmStrike, aggregateExpiryDays } = require('../src/scalperLive');

const ist = (hhmm, date = '2027-01-01') => Date.parse(`${date}T${hhmm}:00+05:30`);

function makeBar(ts, o, h, l, c, v = 1000) {
  return [ts, o, h, l, c, v];
}

test('scalper session window skips opening 5m and post-15:05 IST with no lunch block', () => {
  const cfg = normalizeConfig({});
  assert.equal(isAllowedSessionTime(ist('09:17'), cfg).ok, false);
  assert.equal(isAllowedSessionTime(ist('09:20'), cfg).ok, true);
  assert.equal(isAllowedSessionTime(ist('12:30'), cfg).ok, true);
  assert.equal(isAllowedSessionTime(ist('13:15'), cfg).ok, true);
  assert.equal(isAllowedSessionTime(ist('15:05'), cfg).ok, false);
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

  // Verify backtest returns diagnostics block including rollover & pattern counts
  const base = Date.parse('2027-01-01T09:15:00+05:30');
  const ce = [];
  const pe = [];
  for (let i = 0; i < 15; i += 1) {
    const ts = base + i * 300000;
    ce.push([ts, 10000, 10100, 9950, 10050, 1000, 50000]);
    pe.push([ts, 10000, 10100, 9950, 10000, 1000, 50000]);
  }
  const bt = runScalperBacktest({ ceCandles: ce, peCandles: pe, config: { candleSize: '5m', lots: 1, enableRollover: true, maxRolloversPerDay: 2, autoTune: false }, date: '2027-01-01' });
  assert.ok(bt.diagnostics);
  assert.equal(bt.diagnostics.enableRollover, true);
  assert.equal(bt.diagnostics.maxRolloversPerDay, 2);
  assert.equal(typeof bt.diagnostics.rolloversCount, 'number');
  assert.equal(typeof bt.diagnostics.stoppedBy, 'string');
});

test('scalperPatterns detects Hammer, Engulfing, Double Bottom, Fib Pivots, MTF and Roll-Over flip', () => {
  const { detectCandlePatterns, computeFibPivots, detectChartPatterns, analyzeScalperStructure } = require('../src/scalperPatterns');
  const { evaluateRolloverSignal } = require('../src/scalperEngine');
  const base = ist('10:00');
  const mk = (i, o, h, l, c, v = 1000) => ({ timestamp: base + i * 60000, open: o, high: h, low: l, close: c, volume: v });

  // Bullish engulfing
  const eng = detectCandlePatterns([mk(0, 10500, 10550, 10100, 10150), mk(1, 10100, 10650, 10080, 10600)]);
  assert.ok(eng.patterns.includes('BULL_ENGULFING'));
  assert.equal(eng.bullish, true);

  // Hammer
  const ham = detectCandlePatterns([mk(0, 10200, 10250, 9600, 10230)]);
  assert.ok(ham.patterns.includes('HAMMER'));

  // Fibonacci Pivots ordering S3 < S2 < S1 < PP < R1 < R2 < R3
  const fib = computeFibPivots(null, { high: 15000, low: 10000, close: 13000 });
  assert.ok(fib.s3 < fib.s2 && fib.s2 < fib.s1 && fib.s1 < fib.pp && fib.pp < fib.r1 && fib.r1 < fib.r2 && fib.r2 < fib.r3);

  // Double Bottom
  const dbBars = [
    mk(0, 11000, 11050, 10800, 10850),
    mk(1, 10850, 10900, 10100, 10200),
    mk(2, 10200, 10250, 10000, 10100), // L1
    mk(3, 10100, 10600, 10080, 10550),
    mk(4, 10550, 10800, 10500, 10700), // bounce
    mk(5, 10700, 10720, 10200, 10250),
    mk(6, 10250, 10280, 10040, 10120), // L2
    mk(7, 10120, 10650, 10100, 10620), // reclaim
  ];
  const cp = detectChartPatterns(dbBars);
  assert.ok(cp.patterns.includes('DOUBLE_BOTTOM'));

  // Default lean mode uses ONLY EMA, VWAP, Volume, Trend, Chart Patterns & Candle Types
  const leanStruct = analyzeScalperStructure(dbBars);
  assert.ok(['UPTREND', 'DOWNTREND', 'SIDEWAYS'].includes(leanStruct.mtf.h1Trend));
  assert.equal(leanStruct.fibPivots, null);
  assert.equal(leanStruct.smc, null);
  assert.equal(leanStruct.parabolicSar, null);
  assert.equal(leanStruct.orderFlow, null);
  assert.equal(leanStruct.volumeProfile, null);
  // Advanced extras still work cleanly when opted in
  const fullStruct = analyzeScalperStructure(dbBars, { useAdvancedExtras: true });
  assert.ok(fullStruct.fibPivots);

  // Roll-Over CE -> PE when PE breaks out strongly with volume & pattern while CE stalls
  const cfg = normalizeConfig({ enableRollover: true, maxRolloversPerDay: 2, useParentIndex: false, usePatterns: true });
  const ceStall = Array.from({ length: 10 }, (_, i) => mk(i, 12000, 12100, 11900, 11950, 900));
  const peFlat = Array.from({ length: 9 }, (_, i) => mk(i, 10000, 10150, 9950, 10050, 1000));
  const peSurge = [...peFlat, mk(9, 10040, 10750, 10020, 10700, 2200)];
  const ro = evaluateRolloverSignal({ side: 'CE', entryPaise: 12000 }, ceStall, peSurge, cfg, { now: ist('11:00'), rolloversCount: 0, currentLtpPaise: 11950 });
  assert.equal(ro.rollover, true);
  assert.equal(ro.targetSide, 'PE');
});

test('detectSmcConcepts identifies Institutional Candle, BOS/CHoCH, Liquidity Sweep, Order Block and FVG', () => {
  const { detectSmcConcepts } = require('../src/scalperPatterns');
  const base = ist('10:00');
  const mk = (i, o, h, l, c, v = 1000) => ({ timestamp: base + i * 60000, open: o, high: h, low: l, close: c, volume: v });

  // Downtrend making lower highs/lows, then big institutional green candle breaks last lower high -> BULL_CHOCH + INST_BULL
  const bars = [
    mk(0, 11000, 11100, 10800, 10900, 900),
    mk(1, 10900, 11300, 10850, 11200, 900), // H1=11300
    mk(2, 11200, 11250, 10600, 10650, 900),
    mk(3, 10650, 10700, 10400, 10500, 900), // L1=10400
    mk(4, 10500, 10900, 10480, 10800, 900), // H2=10900 (< H1)
    mk(5, 10800, 10820, 10200, 10250, 900),
    mk(6, 10250, 10300, 10100, 10150, 900), // L2=10100 (< L1)
    mk(7, 10150, 10400, 10120, 10350, 900),
    mk(8, 10350, 11150, 10340, 11100, 2600), // institutional break > H2 (10900)
  ];
  const smc = detectSmcConcepts(bars);
  assert.equal(smc.institutionalCandle, 'BULL');
  assert.equal(smc.choch, 'BULL');
  assert.ok(smc.bullTags.includes('INST_BULL'));
  assert.ok(smc.bullTags.includes('BULL_CHOCH'));

  // Liquidity sweep below swing low (10100) snapping back up with long lower wick
  const sweepBars = [
    ...bars.slice(0, 8),
    mk(8, 10150, 10350, 9950, 10320, 2000),
  ];
  const sweep = detectSmcConcepts(sweepBars);
  assert.equal(sweep.liquiditySweep, 'BULL_SWEEP');

  // Bullish Order Block retest: red OB candle -> big impulsive green displacement -> pullback retest
  const obBars = [
    mk(0, 10000, 10080, 9960, 10020, 900),
    mk(1, 10020, 10070, 9950, 10010, 900),
    mk(2, 10010, 10060, 9940, 10000, 900),
    mk(3, 10000, 10050, 9920, 9950, 900), // OB red candle [9920, 10050]
    mk(4, 9950, 10600, 9940, 10550, 2400), // impulse displacement
    mk(5, 10550, 10620, 10300, 10380, 900),
    mk(6, 10380, 10400, 10100, 10150, 900),
    mk(7, 10150, 10200, 9980, 10180, 1200), // retest inside OB [9920, 10050] & close green
  ];
  const ob = detectSmcConcepts(obBars);
  assert.equal(ob.orderBlock?.type, 'BULL_OB');
  assert.equal(ob.orderBlock?.retest, true);
  assert.ok(ob.bullTags.includes('BULL_OB_RETEST'));
});

test('detectBuyDipSellRise and detectEmaRibbon identify dip bounces, overextension and 9/21/50 alignment', () => {
  const { detectBuyDipSellRise, detectEmaRibbon } = require('../src/scalperPatterns');
  const base = ist('10:00');
  const mk = (i, o, h, l, c, v = 1000, oi = 50000) => ({ timestamp: base + i * 60000, open: o, high: h, low: l, close: c, volume: v, openInterest: oi });

  // Steady uptrend -> controlled dip back to EMA9/21 -> green bounce with rising OI
  const dipBars = [
    mk(0, 10000, 10150, 9980, 10120, 1000, 50000),
    mk(1, 10120, 10300, 10100, 10280, 1100, 50500),
    mk(2, 10280, 10450, 10250, 10420, 1200, 51000),
    mk(3, 10420, 10600, 10400, 10580, 1200, 51500),
    mk(4, 10580, 10750, 10550, 10720, 1300, 52000),
    mk(5, 10720, 10850, 10700, 10800, 1300, 52500),
    mk(6, 10800, 10820, 10520, 10560, 950, 52400),
    mk(7, 10560, 10610, 10420, 10480, 900, 52600),
    mk(8, 10480, 10680, 10440, 10650, 1500, 53500), // bounce off EMA9/21
  ];
  const dipRes = detectBuyDipSellRise(dipBars);
  assert.equal(dipRes.action, 'BUY_ON_DIP');
  assert.equal(dipRes.zone, 'DISCOUNT_DIP');

  // Stretched spike well above EMA9 with shooting star rejection -> SELL_ON_RISE
  const riseBars = [
    ...dipBars.slice(0, 8),
    mk(8, 11400, 12100, 11350, 11520, 2200, 52000), // stretched + upper wick rejection
  ];
  const riseRes = detectBuyDipSellRise(riseBars);
  assert.equal(riseRes.action, 'SELL_ON_RISE');
  assert.equal(riseRes.blockChase, true);

  // EMA 9/21/50 ribbon full bull alignment across rising bars
  const upBars = Array.from({ length: 30 }, (_, i) => mk(i, 10000 + i * 50, 10080 + i * 50, 9990 + i * 50, 10045 + i * 50));
  const rib = detectEmaRibbon(upBars);
  assert.equal(rib.alignment, 'FULL_BULL');
  assert.ok(rib.ema9Paise > rib.ema21Paise && rib.ema21Paise > rib.ema50Paise);

  // Parabolic SAR tracks trend cleanly and detects bullish/bearish flips
  const { computeParabolicSar } = require('../src/scalperPatterns');
  const sarUp = computeParabolicSar(upBars);
  assert.equal(sarUp.trend, 'BULL');
  assert.ok(sarUp.sarPaise > 0 && sarUp.sarPaise < upBars[upBars.length - 1].close);

  // Order Flow Delta & Volume Profile (POC / VAL / VAH)
  const { computeOrderFlow, computeVolumeProfile } = require('../src/scalperPatterns');
  const of = computeOrderFlow(upBars);
  assert.equal(of.cvdSlope, 'BULL');
  assert.ok(of.buyPressurePct >= 50 && of.buyPressurePct <= 100);
  const vp = computeVolumeProfile(upBars);
  assert.ok(vp.valPaise <= vp.pocPaise && vp.pocPaise <= vp.vahPaise);

  // VWAP Pullback (impulse -> calm retrace to VWAP/EMA 9-15 -> bullish confirmation candle)
  const { detectVwapPullback } = require('../src/scalperPatterns');
  const pbBars = [
    mk(0, 10000, 10060, 9980, 10020, 1000),
    mk(1, 10020, 10080, 10000, 10040, 1000),
    mk(2, 10040, 10550, 10030, 10500, 2600), // high-vol impulse above VWAP
    mk(3, 10500, 10680, 10480, 10620, 1800),
    mk(4, 10620, 10640, 10420, 10460, 900),
    mk(5, 10460, 10480, 10280, 10330, 850),  // calm retrace toward VWAP/EMA9-15
    mk(6, 10330, 10520, 10300, 10490, 1400), // first bullish confirmation candle
  ];
  const pb = detectVwapPullback(pbBars);
  assert.ok(pb.qualified, true);
});

test('weekdaysBetweenIST returns Mon-Fri dates in custom range including a full month', () => {
  const days = weekdaysBetweenIST('2026-12-24', '2026-12-30', 35);
  // 2026-12-24 Thu, 25 Fri, (26 Sat, 27 Sun skipped), 28 Mon, 29 Tue, 30 Wed
  assert.deepEqual(days, ['2026-12-24', '2026-12-25', '2026-12-28', '2026-12-29', '2026-12-30']);
  const decFull = weekdaysBetweenIST('2026-12-01', '2026-12-31', 35);
  assert.equal(decFull.length, 23); // all 23 weekdays of Dec 2026
  assert.throws(() => weekdaysBetweenIST('2026-12-30', '2026-12-24', 35), /before/i);
  assert.throws(() => weekdaysBetweenIST('2026-12-01', '2026-12-31', 10), /10 weekdays/i);
});

test('Strategy 1 (15m All-Touch) enforces 09:15-10:00 window, all-4 touch, 50pt half SL, min 15pt SL and 10-20pt option target', () => {
  const { normalizeS1Config, computeS1SpotStop, evaluateS1Candle, runStrategy1Day } = require('../src/scalperStrategy1');
  const cfg = normalizeS1Config({ lots: 2, targetPts: 15, minSlPts: 15, largeCandlePts: 50, maxTradesPerDay: 3 });
  assert.equal(cfg.targetPts, 15);
  assert.equal(cfg.minSlPts, 15);

  // Small 8pt candle -> SL raised to minimum 15 pts
  const smallSl = computeS1SpotStop('CE', { high: 2508000, low: 2507200, close: 2507900 }, cfg);
  assert.equal(smallSl.effectiveSlPts, 15);
  assert.equal(smallSl.slRule, 'MIN_15PT_FLOOR');

  // Huge 60pt candle -> SL cut at 50% = 30 pts
  const bigSl = computeS1SpotStop('CE', { high: 2510000, low: 2504000, close: 2509500 }, cfg);
  assert.equal(bigSl.effectiveSlPts, 30);
  assert.equal(bigSl.slRule, 'HALF_50PT_CANDLE');

  // Window check: 10:00 AM rejected, 09:15 AM accepted when touching all 4 lines & strong close above
  const ind = { ema5: 2500500, ema9: 2500200, ema20: 2500000, sma20: 2499800 };
  assert.equal(evaluateS1Candle({ timestamp: ist('10:00'), open: 2499500, high: 2502000, low: 2499400, close: 2501800 }, ind, cfg).side, null);
  assert.equal(evaluateS1Candle({ timestamp: ist('09:15'), open: 2499600, high: 2502000, low: 2499500, close: 2501800 }, ind, cfg).side, 'CE');
  // Misses SMA 20 -> rejected
  assert.equal(evaluateS1Candle({ timestamp: ist('09:15'), open: 2500000, high: 2502000, low: 2499900, close: 2501800 }, ind, cfg).side, null);

  // Full day replay with 25 warmup bars + 09:15 All-Touch CE hit -> exits at +15pt option target
  const spotBars = [];
  const prevBase = Date.parse('2026-12-31T09:15:00+05:30');
  for (let i = 0; i < 25; i += 1) {
    const p = 2500000;
    spotBars.push([prevBase + i * 900000, p, p + 400, p - 400, p, 1000]);
  }
  spotBars.push([ist('09:15'), 2499000, 2502500, 2498800, 2502200, 2000]); // touches all 4 at 25000 & closes strongly above
  spotBars.push([ist('09:30'), 2502200, 2504000, 2502000, 2503800, 1800]);
  const ceBars = [
    [ist('09:15'), 12000, 13000, 11800, 12800, 5000],
    [ist('09:30'), 12800, 14600, 12700, 14400, 5000], // hits +15pt target (128 -> 143)
  ];
  const peBars = [
    [ist('09:15'), 12000, 12200, 11000, 11200, 5000],
    [ist('09:30'), 11200, 11400, 9800, 10000, 5000],
  ];
  const dayRes = runStrategy1Day({ date: '2027-01-01', allSpot15m: spotBars, ce15m: ceBars, pe15m: peBars, config: cfg });
  assert.equal(dayRes.trades.length, 1);
  assert.equal(dayRes.trades[0].side, 'CE');
  assert.equal(dayRes.trades[0].exitReason, 'PREMIUM_TARGET_HIT');
  assert.equal(dayRes.trades[0].optionPts, 15);
  assert.equal(dayRes.trades[0].spotSlPts, 34); // candle 24988..25022 = 34pt < 50pt, > 15pt
});

test('runStrategyLab executes all 10 strategies side-by-side and ranks leaderboard by Net P&L', () => {
  const { runStrategyLab, LAB_STRATEGIES } = require('../src/scalperLab');
  const { resampleCandles } = require('../src/scalperPatterns');
  const allSpot5m = [];
  const prevBase = Date.parse('2026-12-31T09:15:00+05:30');
  for (let i = 0; i < 40; i += 1) {
    const p = 2500000 + Math.sin(i * 0.4) * 3000;
    allSpot5m.push([prevBase + i * 300000, p, p + 800, p - 800, p + 100, 0]);
  }
  const dayBase = Date.parse('2027-01-01T09:15:00+05:30');
  const ce5m = [];
  const pe5m = [];
  for (let i = 0; i < 65; i += 1) {
    const ts = dayBase + i * 300000;
    const p = 2500000 + Math.sin(i * 0.25) * 6000 + i * 120;
    allSpot5m.push([ts, p, p + 1200, p - 900, p + 250, 0]);
    const cp = 12000 + i * 35;
    const pp = Math.max(2000, 12000 - i * 25);
    ce5m.push([ts, cp, cp + 350, cp - 200, cp + 120, 2000 + (i % 5) * 500]);
    pe5m.push([ts, pp, pp + 250, pp - 200, pp - 80, 1800 + (i % 4) * 400]);
  }
  const norm = (arr) => arr.map(([timestamp, open, high, low, close, volume]) => ({ timestamp, open, high, low, close, volume }));
  const res = runStrategyLab({
    allSpot5m: norm(allSpot5m),
    allSpot15m: resampleCandles(norm(allSpot5m), 900000),
    dayBundles: [{
      date: '2027-01-01',
      weekday: 'Fri',
      selectedStrike: 25000,
      dayOpenSpot: 25000,
      ce5m: norm(ce5m),
      pe5m: norm(pe5m),
      ce15m: resampleCandles(norm(ce5m), 900000),
      pe15m: resampleCandles(norm(pe5m), 900000),
    }],
    config: { lots: 1, stopLossPts: 7, breakevenPts: 8, targetPts: 0, maxTradesPerDay: 4 },
  });
  assert.equal(res.leaderboard.length, LAB_STRATEGIES.length);
  assert.equal(LAB_STRATEGIES.length, 40);
  assert.equal(new Set(LAB_STRATEGIES.map((s) => s.id)).size, 40);
  assert.equal(LAB_STRATEGIES.filter((s) => s.batch === 'new').length, 20);
  assert.equal(res.leaderboard.length, 40);
  assert.ok(res.leaderboard[0].rank === 1 && res.winner);
  for (let i = 1; i < res.leaderboard.length; i += 1) {
    assert.ok(res.leaderboard[i - 1].summary.totalNetPnlInr >= res.leaderboard[i].summary.totalNetPnlInr);
  }
});

test('evaluateDonchian10 breaks cleanly above/below 10-bar Spot channel and rejects weak body', () => {
  const { evaluateDonchian10 } = require('../src/scalperLab');
  const base = ist('09:30');
  const flat10 = Array.from({ length: 10 }, (_, i) => ({
    timestamp: base + i * 300000,
    open: 2500000,
    high: 2502000,
    low: 2498000,
    close: 2500500,
    volume: 0,
  }));
  // Strong close above 25020 -> CE
  const up = evaluateDonchian10([...flat10, { timestamp: ist('10:20'), open: 2500500, high: 2504000, low: 2500300, close: 2503800, volume: 0 }]);
  assert.equal(up.side, 'CE');
  // Strong close below 24980 -> PE
  const dn = evaluateDonchian10([...flat10, { timestamp: ist('10:20'), open: 2499500, high: 2499700, low: 2496000, close: 2496200, volume: 0 }]);
  assert.equal(dn.side, 'PE');
  // Weak tiny body wick above 25020 -> ignored
  const weak = evaluateDonchian10([...flat10, { timestamp: ist('10:20'), open: 2502200, high: 2505000, low: 2500000, close: 2502500, volume: 0 }]);
  assert.equal(weak.side, null);
  // Outside window (15:00) -> ignored
  const late = evaluateDonchian10([...flat10, { timestamp: ist('15:00'), open: 2500500, high: 2504000, low: 2500300, close: 2503800, volume: 0 }]);
  assert.equal(late.side, null);
});

test('runDonchian10Backtest enforces maxDailyLossInr and maxConsecutiveLosses parity locks', () => {
  const { runDonchian10Backtest, normalizeDonchian10Config } = require('../src/scalperLab');
  // 0 = auto maxDailyLossInr; explicit 0 for maxConsecutiveLosses = off
  const autoCfg = normalizeDonchian10Config({ lots: 1, maxDailyLossInr: 0, maxConsecutiveLosses: 0 });
  assert.ok(autoCfg.maxDailyLossInr >= 500);
  assert.equal(autoCfg.maxConsecutiveLosses, 0);
  assert.equal(autoCfg.applyRiskLocks, true);

  // Build 1 day with TWO clear Donchian-10 CE breakouts that BOTH immediately stop out
  const daySpot = [];
  const ce5m = [];
  const pe5m = [];
  const start = Date.parse('2027-01-01T09:15:00+05:30');
  for (let i = 0; i < 40; i += 1) {
    const ts = start + i * 300000;
    let open = 2500000;
    let high = 2501000;
    let low = 2499000;
    let close = 2500200;
    let ceOpen = 12000;
    let ceHigh = 12100;
    let ceLow = 11900;
    let ceClose = 12000;
    if (i === 12) {
      // Breakout #1 up
      open = 2500500; high = 2503000; low = 2500400; close = 2502800;
      ceOpen = 12000; ceHigh = 12200; ceLow = 12000; ceClose = 12200;
    } else if (i === 13) {
      // Immediate stop-out
      ceOpen = 12200; ceHigh = 12200; ceLow = 11000; ceClose = 11100;
    } else if (i === 28) {
      // Breakout #2 up (past bar 12 channel too)
      open = 2501000; high = 2505000; low = 2500900; close = 2504800;
      ceOpen = 12000; ceHigh = 12200; ceLow = 12000; ceClose = 12200;
    } else if (i === 29) {
      // Immediate stop-out
      ceOpen = 12200; ceHigh = 12200; ceLow = 11000; ceClose = 11100;
    }
    daySpot.push({ timestamp: ts, open, high, low, close, volume: 0 });
    ce5m.push({ timestamp: ts, open: ceOpen, high: ceHigh, low: ceLow, close: ceClose, volume: 1000 });
    pe5m.push({ timestamp: ts, open: 12000, high: 12100, low: 11900, close: 12000, volume: 1000 });
  }
  const bundle = { date: '2027-01-01', weekday: 'Fri', selectedStrike: 25000, dayOpenSpot: 25000, ce5m, pe5m };

  // With both locks loose -> takes both losing trades
  const unlocked = runDonchian10Backtest({
    allSpot5m: daySpot,
    dayBundles: [bundle],
    config: { lots: 1, stopLossPts: 7, breakevenPts: 8, maxTradesPerDay: 4, maxDailyLossInr: 10000, maxConsecutiveLosses: 0 },
  });
  assert.equal(unlocked.days[0].metrics.trades, 2);
  assert.equal(unlocked.days[0].metrics.lockedBy, null);

  // With maxConsecutiveLosses=1 -> locks after 1st loss
  const streakLocked = runDonchian10Backtest({
    allSpot5m: daySpot,
    dayBundles: [bundle],
    config: { lots: 1, stopLossPts: 7, breakevenPts: 8, maxTradesPerDay: 4, maxDailyLossInr: 10000, maxConsecutiveLosses: 1 },
  });
  assert.equal(streakLocked.days[0].metrics.trades, 1);
  assert.equal(streakLocked.days[0].metrics.lockedBy, 'CONSECUTIVE_LOSS_LOCK');

  // With tight maxDailyLossInr=500 -> locks after 1st loss (-527 <= -500)
  const lossLocked = runDonchian10Backtest({
    allSpot5m: daySpot,
    dayBundles: [bundle],
    config: { lots: 1, stopLossPts: 7, breakevenPts: 8, maxTradesPerDay: 4, maxDailyLossInr: 500, maxConsecutiveLosses: 0 },
  });
  assert.equal(lossLocked.days[0].metrics.trades, 1);
  assert.equal(lossLocked.days[0].metrics.lockedBy, 'DAILY_LOSS_LOCK');
});

test('resolvedFilledQty falls back to qty/quantity when SAHI marks COMPLETE without filled_qty', () => {
  const { resolvedFilledQty } = require('../src/scalperLive');
  assert.equal(resolvedFilledQty({ status: 'COMPLETE', filled_qty: 65, qty: 65 }), 65);
  assert.equal(resolvedFilledQty({ status: 'COMPLETE', filled_quantity: 130 }), 130);
  assert.equal(resolvedFilledQty({ status: 'COMPLETE', qty: 65 }), 65);
  assert.equal(resolvedFilledQty({ status: 'FILLED', quantity: 195 }), 195);
  assert.equal(resolvedFilledQty({ status: 'OPEN', filled_qty: 0, qty: 65 }), 0);
  assert.equal(resolvedFilledQty({ status: 'REJECTED', qty: 65 }), 0);
  assert.equal(resolvedFilledQty(null), 0);
});
