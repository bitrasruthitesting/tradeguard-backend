'use strict';

// Strategy 1: 15m "All-Touch" Opening-Window Scalper (09:15–10:00 AM IST)
// Exact user rules:
//   - Timeframe: 15m candles only (NIFTY Spot for signals, CE/PE ATM options for premium target)
//   - Entry window: ONLY 09:15–10:00 AM IST (candles opening at 09:15, 09:30, 09:45)
//   - 4 indicators: EMA 5, EMA 9, EMA 20, SMA 20
//   - All-Touch: entry candle [low, high] must touch ALL 4 lines (EMA 5, 9, 20, SMA 20)
//   - Strong candle: |close - open| / (high - low) >= minBodyRatio (default 0.45)
//   - Direction:
//       * Green candle closing strictly ABOVE all 4 lines -> Buy CE (bullish)
//       * Red candle closing strictly BELOW all 4 lines   -> Buy PE (bearish)
//   - Stop Loss (on Spot index points):
//       * Bullish (CE): raw SL = candle low   (entrySpot - low)
//       * Bearish (PE): raw SL = candle high  (high - entrySpot)
//       * If candle range >= 50 pts -> cut SL at 50% of the candle range
//       * Minimum SL = 15 pts (small 3/5/10pt stops are widened to 15 pts)
//   - Target (on Option premium):
//       * Exit once option premium reaches +10 to +20 pts (default +15 pts)
//   - Max 3 trades per day, no chasing outside qualifying setups.

const { normalizeBars, istMinutesOfDay, estimatedChargesInr } = require('./scalperEngine');

const S1_DEFAULTS = Object.freeze({
  lots: 1,
  lotSize: 65,
  targetPts: 15, // Option premium target (10–20 pts)
  minSlPts: 15, // Spot minimum SL points
  largeCandlePts: 50, // >= 50 pt candle -> cut SL to 50% of candle
  maxTradesPerDay: 3, // Hard cap: max 3 trades/day
  minBodyRatio: 0.45, // Strong candle threshold
  roundTripChargesPerTradeInr: 0, // 0 = auto (50 + lots * 22)
});

function normalizeS1Config(input = {}) {
  const num = (v, fb, min = -Infinity, max = Infinity) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return fb;
    return Math.max(min, Math.min(max, n));
  };
  const lots = Math.round(num(input.lots, S1_DEFAULTS.lots, 1, 100));
  const lotSize = Math.round(num(input.lotSize, S1_DEFAULTS.lotSize, 1, 10000));
  const roundTripChargesPerTradeInr =
    num(input.roundTripChargesPerTradeInr, 0, 0, 5000) > 0
      ? num(input.roundTripChargesPerTradeInr, 0, 0, 5000)
      : estimatedChargesInr(lots);
  return {
    lots,
    lotSize,
    quantity: lots * lotSize,
    targetPts: num(input.targetPts, S1_DEFAULTS.targetPts, 0, 200),
    minSlPts: num(input.minSlPts, S1_DEFAULTS.minSlPts, 1, 200),
    largeCandlePts: num(input.largeCandlePts, S1_DEFAULTS.largeCandlePts, 10, 300),
    maxTradesPerDay: Math.round(num(input.maxTradesPerDay, S1_DEFAULTS.maxTradesPerDay, 1, 10)),
    minBodyRatio: num(input.minBodyRatio, S1_DEFAULTS.minBodyRatio, 0.2, 0.9),
    roundTripChargesPerTradeInr,
  };
}

function emaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  const k = 2 / (period + 1);
  let sum = 0;
  for (let i = 0; i < period; i += 1) sum += values[i];
  let ema = sum / period;
  out[period - 1] = ema;
  for (let i = period; i < values.length; i += 1) {
    ema = values[i] * k + ema * (1 - k);
    out[i] = ema;
  }
  return out;
}

function smaSeries(values, period) {
  const out = new Array(values.length).fill(null);
  if (values.length < period) return out;
  let sum = 0;
  for (let i = 0; i < values.length; i += 1) {
    sum += values[i];
    if (i >= period) sum -= values[i - period];
    if (i >= period - 1) out[i] = sum / period;
  }
  return out;
}

function istDateKey(timestampMs) {
  return new Date(Number(timestampMs) + 5.5 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// Evaluates Strategy 1 SL rules on NIFTY Spot points:
//   - Raw SL = entrySpot - candle.low (CE) or candle.high - entrySpot (PE)
//   - If candle range >= largeCandlePts (50 pts) -> cut SL to 50% of candle range
//   - Enforce minimum SL = minSlPts (15 pts)
function computeS1SpotStop(side, bar, cfg) {
  const entrySpotRs = bar.close / 100;
  const rangePts = (bar.high - bar.low) / 100;
  const rawSlPts = side === 'CE' ? (bar.close - bar.low) / 100 : (bar.high - bar.close) / 100;
  let slPts = rawSlPts;
  let slRule = 'CANDLE_EXTREME';

  if (rangePts >= cfg.largeCandlePts) {
    slPts = rangePts * 0.5;
    slRule = 'HALF_50PT_CANDLE';
  }
  if (slPts < cfg.minSlPts) {
    slPts = cfg.minSlPts;
    slRule = rangePts >= cfg.largeCandlePts ? 'HALF_THEN_MIN15' : 'MIN_15PT_FLOOR';
  }
  const stopSpotRs = side === 'CE' ? entrySpotRs - slPts : entrySpotRs + slPts;
  return {
    entrySpotRs: Number(entrySpotRs.toFixed(2)),
    stopSpotRs: Number(stopSpotRs.toFixed(2)),
    candleRangePts: Number(rangePts.toFixed(2)),
    rawSlPts: Number(rawSlPts.toFixed(2)),
    effectiveSlPts: Number(slPts.toFixed(2)),
    slRule,
  };
}

// Evaluates a single completed 15m Spot candle against the 4-indicator All-Touch rules.
function evaluateS1Candle(bar, ind, cfg) {
  if (!bar || !ind) return { side: null, reason: 'Warming up indicators' };
  const { ema5, ema9, ema20, sma20 } = ind;
  if ([ema5, ema9, ema20, sma20].some((v) => v == null || !Number.isFinite(v))) {
    return { side: null, reason: 'Warming up EMA 5/9/20 & SMA 20' };
  }
  const mins = istMinutesOfDay(bar.timestamp);
  // Strictly 09:15 AM to 10:00 AM IST -> 15m bars opening at 09:15 (555), 09:30 (570), 09:45 (585)
  if (mins < 9 * 60 + 15 || mins >= 10 * 60) {
    return { side: null, reason: 'Outside 09:15–10:00 AM IST window' };
  }
  const range = bar.high - bar.low;
  if (!(range > 0)) return { side: null, reason: 'Flat candle' };

  const lines = [ema5, ema9, ema20, sma20];
  const allTouched = lines.every((lv) => bar.low <= lv && bar.high >= lv);
  if (!allTouched) return { side: null, reason: 'Did not touch all 4 lines (EMA 5/9/20 & SMA 20)' };

  const body = bar.close - bar.open;
  const bodyRatio = Math.abs(body) / range;
  const isStrong = bodyRatio >= cfg.minBodyRatio;
  if (!isStrong) {
    return { side: null, reason: `Weak candle (body ${(bodyRatio * 100).toFixed(0)}% < ${(cfg.minBodyRatio * 100).toFixed(0)}%)` };
  }

  const maxLine = Math.max(...lines);
  const minLine = Math.min(...lines);
  if (body > 0 && bar.close > maxLine) {
    return {
      side: 'CE',
      bodyRatio: Number(bodyRatio.toFixed(2)),
      indicators: {
        ema5: Number((ema5 / 100).toFixed(2)),
        ema9: Number((ema9 / 100).toFixed(2)),
        ema20: Number((ema20 / 100).toFixed(2)),
        sma20: Number((sma20 / 100).toFixed(2)),
      },
      reason: 'All-Touch bullish close above EMA 5/9/20 & SMA 20',
    };
  }
  if (body < 0 && bar.close < minLine) {
    return {
      side: 'PE',
      bodyRatio: Number(bodyRatio.toFixed(2)),
      indicators: {
        ema5: Number((ema5 / 100).toFixed(2)),
        ema9: Number((ema9 / 100).toFixed(2)),
        ema20: Number((ema20 / 100).toFixed(2)),
        sma20: Number((sma20 / 100).toFixed(2)),
      },
      reason: 'All-Touch bearish close below EMA 5/9/20 & SMA 20',
    };
  }
  return { side: null, reason: 'All-Touch candle closed inside MA cluster (no clean breakout)' };
}

// Replays Strategy 1 for ONE trading day using warmed-up Spot 15m series + that day's CE/PE 15m option bars.
function runStrategy1Day({ date, allSpot15m = [], ce15m = [], pe15m = [], config = {} }) {
  const cfg = normalizeS1Config(config);
  const spotAll = normalizeBars(allSpot15m);
  const closes = spotAll.map((b) => b.close);
  const e5 = emaSeries(closes, 5);
  const e9 = emaSeries(closes, 9);
  const e20 = emaSeries(closes, 20);
  const s20 = smaSeries(closes, 20);

  const ceMap = new Map(normalizeBars(ce15m).map((b) => [b.timestamp, b]));
  const peMap = new Map(normalizeBars(pe15m).map((b) => [b.timestamp, b]));

  const dayIndices = [];
  for (let i = 0; i < spotAll.length; i += 1) {
    if (istDateKey(spotAll[i].timestamp) === date) dayIndices.push(i);
  }
  if (!dayIndices.length) {
    return { date, trades: [], metrics: emptyMetrics(), signalsChecked: 0, skippedReason: 'No 15m Spot candles' };
  }

  let pos = null;
  let signalsChecked = 0;
  let grossPnlInr = 0;
  let chargesInr = 0;
  let netPnlInr = 0;
  let peakEquity = 0;
  let maxDrawdownInr = 0;
  const trades = [];
  const exitReasons = {};

  for (const idx of dayIndices) {
    const bar = spotAll[idx];
    const barCloseMs = bar.timestamp + 900000;
    const optBarFor = (side) => (side === 'CE' ? ceMap.get(bar.timestamp) : peMap.get(bar.timestamp)) || null;

    if (pos) {
      const optBar = optBarFor(pos.side);
      const stopPaise = Math.round(pos.stopSpotRs * 100);
      const spotSlHit = pos.side === 'CE' ? bar.low <= stopPaise : bar.high >= stopPaise;
      const optTargetPaise = pos.entryOptPaise + Math.round(cfg.targetPts * 100);
      const targetHit = cfg.targetPts > 0 && optBar && optBar.high >= optTargetPaise;

      let exitReason = null;
      let exitOptPaise = optBar ? optBar.close : pos.lastOptClosePaise;

      // Conservative ordering: SL evaluated before Target on same 15m bar
      if (spotSlHit) {
        exitReason = 'SPOT_SL_HIT';
        exitOptPaise = optBar ? optBar.close : pos.lastOptClosePaise;
      } else if (targetHit) {
        exitReason = 'PREMIUM_TARGET_HIT';
        exitOptPaise = optTargetPaise;
      }
      if (optBar) pos.lastOptClosePaise = optBar.close;

      if (exitReason) {
        const pts = (exitOptPaise - pos.entryOptPaise) / 100;
        const gross = pts * cfg.quantity;
        const charges = cfg.roundTripChargesPerTradeInr;
        const net = gross - charges;
        grossPnlInr = Number((grossPnlInr + gross).toFixed(2));
        chargesInr = Number((chargesInr + charges).toFixed(2));
        netPnlInr = Number((netPnlInr + net).toFixed(2));
        peakEquity = Math.max(peakEquity, netPnlInr);
        maxDrawdownInr = Math.max(maxDrawdownInr, peakEquity - netPnlInr);
        exitReasons[exitReason] = (exitReasons[exitReason] || 0) + 1;
        trades.push({
          index: trades.length + 1,
          side: pos.side,
          entryTime: pos.entryTime,
          exitTime: barCloseMs,
          qty: cfg.quantity,
          entrySpot: pos.entrySpotRs,
          stopSpot: pos.stopSpotRs,
          candleRangePts: pos.candleRangePts,
          spotSlPts: pos.effectiveSlPts,
          slRule: pos.slRule,
          indicators: pos.indicators,
          bodyRatio: pos.bodyRatio,
          entryOptPrice: Number((pos.entryOptPaise / 100).toFixed(2)),
          targetOptPrice: Number((optTargetPaise / 100).toFixed(2)),
          exitOptPrice: Number((exitOptPaise / 100).toFixed(2)),
          optionPts: Number(pts.toFixed(2)),
          grossPnlInr: Number(gross.toFixed(2)),
          chargesInr: Number(charges.toFixed(2)),
          netPnlInr: Number(net.toFixed(2)),
          exitReason,
        });
        pos = null;
      }
      continue;
    }

    if (trades.length >= cfg.maxTradesPerDay) continue;
    const mins = istMinutesOfDay(bar.timestamp);
    if (mins < 9 * 60 + 15 || mins >= 10 * 60) continue;
    signalsChecked += 1;

    const ind = { ema5: e5[idx], ema9: e9[idx], ema20: e20[idx], sma20: s20[idx] };
    const sig = evaluateS1Candle(bar, ind, cfg);
    if (!sig.side) continue;

    const optBar = optBarFor(sig.side);
    if (!optBar || !(optBar.close > 0)) continue;
    const slInfo = computeS1SpotStop(sig.side, bar, cfg);
    pos = {
      side: sig.side,
      entryTime: barCloseMs,
      entryOptPaise: optBar.close,
      lastOptClosePaise: optBar.close,
      bodyRatio: sig.bodyRatio,
      indicators: sig.indicators,
      ...slInfo,
    };
  }

  // Force close any trade still open at end of day
  if (pos) {
    const lastSpot = spotAll[dayIndices[dayIndices.length - 1]];
    const lastOpt = pos.side === 'CE' ? ceMap.get(lastSpot.timestamp) : peMap.get(lastSpot.timestamp);
    const exitOptPaise = lastOpt ? lastOpt.close : pos.lastOptClosePaise;
    const pts = (exitOptPaise - pos.entryOptPaise) / 100;
    const gross = pts * cfg.quantity;
    const charges = cfg.roundTripChargesPerTradeInr;
    const net = gross - charges;
    grossPnlInr = Number((grossPnlInr + gross).toFixed(2));
    chargesInr = Number((chargesInr + charges).toFixed(2));
    netPnlInr = Number((netPnlInr + net).toFixed(2));
    peakEquity = Math.max(peakEquity, netPnlInr);
    maxDrawdownInr = Math.max(maxDrawdownInr, peakEquity - netPnlInr);
    exitReasons.EOD_CLOSE = (exitReasons.EOD_CLOSE || 0) + 1;
    trades.push({
      index: trades.length + 1,
      side: pos.side,
      entryTime: pos.entryTime,
      exitTime: lastSpot.timestamp + 900000,
      qty: cfg.quantity,
      entrySpot: pos.entrySpotRs,
      stopSpot: pos.stopSpotRs,
      candleRangePts: pos.candleRangePts,
      spotSlPts: pos.effectiveSlPts,
      slRule: pos.slRule,
      indicators: pos.indicators,
      bodyRatio: pos.bodyRatio,
      entryOptPrice: Number((pos.entryOptPaise / 100).toFixed(2)),
      targetOptPrice: Number(((pos.entryOptPaise + Math.round(cfg.targetPts * 100)) / 100).toFixed(2)),
      exitOptPrice: Number((exitOptPaise / 100).toFixed(2)),
      optionPts: Number(pts.toFixed(2)),
      grossPnlInr: Number(gross.toFixed(2)),
      chargesInr: Number(charges.toFixed(2)),
      netPnlInr: Number(net.toFixed(2)),
      exitReason: 'EOD_CLOSE',
    });
  }

  const wins = trades.filter((t) => t.netPnlInr > 0);
  const losses = trades.filter((t) => t.netPnlInr < 0);
  const sumWin = wins.reduce((s, t) => s + t.netPnlInr, 0);
  const sumLoss = Math.abs(losses.reduce((s, t) => s + t.netPnlInr, 0));
  return {
    date,
    signalsChecked,
    exitReasons,
    metrics: {
      trades: trades.length,
      wins: wins.length,
      losses: losses.length,
      winRatePct: trades.length ? Number(((wins.length / trades.length) * 100).toFixed(1)) : 0,
      grossPnlInr,
      chargesInr,
      netPnlInr,
      maxDrawdownInr: Number(maxDrawdownInr.toFixed(2)),
      profitFactor: sumLoss > 0 ? Number((sumWin / sumLoss).toFixed(2)) : sumWin > 0 ? 99 : 0,
    },
    trades,
  };
}

function emptyMetrics() {
  return {
    trades: 0,
    wins: 0,
    losses: 0,
    winRatePct: 0,
    grossPnlInr: 0,
    chargesInr: 0,
    netPnlInr: 0,
    maxDrawdownInr: 0,
    profitFactor: 0,
  };
}

module.exports = {
  S1_DEFAULTS,
  normalizeS1Config,
  emaSeries,
  smaSeries,
  computeS1SpotStop,
  evaluateS1Candle,
  runStrategy1Day,
};
